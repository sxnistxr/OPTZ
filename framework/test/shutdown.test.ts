// Graceful shutdown: optz start finishes requests in flight and after()/waitUntil() work on
// SIGTERM before it exits.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../src/build";
import { createApp } from "../src/handler";
import { compilePattern } from "../src/match";
import type { Manifest } from "../src/manifest";
import { backgroundWork, drain } from "../src/server";
import { after } from "../src/server-api";
import { resolveConfig } from "../src/types";

const root = join(import.meta.dir, "../.tmp", `shutdown-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("drain waits for requests in flight and background work, and refuses new connections", async () => {
  const background = backgroundWork();
  const server = Bun.serve({ port: 0, async fetch() { await Bun.sleep(150); return new Response("done"); } });
  const t0 = performance.now();
  const inFlight = fetch(`http://127.0.0.1:${server.port}/`).then((r) => r.text());
  await Bun.sleep(20);
  let backgroundDone = false;
  background.platform.waitUntil(Bun.sleep(250).then(() => { backgroundDone = true; }));
  expect(await drain(server, background, 5000)).toBe("drained");
  expect(backgroundDone).toBe(true);
  expect(performance.now() - t0).toBeGreaterThanOrEqual(240);
  expect(await inFlight).toBe("done");
  expect(await fetch(`http://127.0.0.1:${server.port}/`).then(() => "accepted", () => "refused")).toBe("refused");
});

test("drain gives up after the timeout", async () => {
  const background = backgroundWork();
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  background.platform.waitUntil(new Promise(() => {}));
  const t0 = performance.now();
  expect(await drain(server, background, 100)).toBe("timeout");
  expect(performance.now() - t0).toBeLessThan(1000);
});

test("failed background work still counts as finished", async () => {
  const background = backgroundWork();
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  background.platform.waitUntil(Promise.reject(new Error("boom")));
  expect(await drain(server, background, 1000)).toBe("drained");
});

test("the app hands after() work to its waitUntil on the fast API path", async () => {
  const background = backgroundWork();
  const manifest: Manifest = {
    version: 3, builtAt: 0, mode: "islands", entry: "/entry.js", css: [], islands: {}, rootLayouts: [], redirects: {}, slots: [], intercepts: [], actions: {}, fonts: [], apiStatic: {},
    routes: [{ pattern: "/api/job", segments: compilePattern("/api/job"), file: "job.ts", kind: "api", render: "dynamic", hasLoader: false, layouts: [], preload: [] }],
  };
  let ran = false;
  const app = await createApp({
    manifest, config: resolveConfig({}), files: new Map(), waitUntil: background.platform.waitUntil,
    platform: { load: async () => ({ GET: () => { after(async () => { await Bun.sleep(50); ran = true; }); return Response.json({ ok: true }); } }) },
  });
  expect((await app.fetch(new Request("http://site.test/api/job"))).status).toBe(200);
  expect(background.pending.size).toBe(1);
  await Promise.all([...background.pending]);
  expect(ran).toBe(true);
});

test.each([1, 2])("optz start with %d worker(s) on SIGTERM answers the request in flight, runs after() work, then exits 0", async (workers) => {
  const file = (f: string, s: string) => { mkdirSync(join(root, f, ".."), { recursive: true }); writeFileSync(join(root, f), s); };
  const marker = join(root, `after-ran-${workers}.txt`);
  file("app/routes/index.tsx", "export default function Home() { return <h1>home</h1>; }\n");
  file("app/api/slow.ts", `import { after } from "optz/server";
import { writeFileSync } from "node:fs";
export const GET = async () => {
  await Bun.sleep(400);
  after(async () => { await Bun.sleep(300); writeFileSync(${JSON.stringify(marker)}, "yes"); });
  return Response.json({ slow: true });
};
`);
  await build({ root, config: resolveConfig({}) });
  const port = 40000 + (process.pid % 20000) + workers;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "start"], {
    cwd: root, env: { ...process.env, NODE_ENV: "production", PORT: String(port), OPTZ_WORKERS: String(workers) }, stdout: "pipe", stderr: "pipe",
  });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)) break;
      await Bun.sleep(50);
    }
    const slow = fetch(`http://127.0.0.1:${port}/api/slow`).then((r) => r.json());
    await Bun.sleep(100);
    proc.kill("SIGTERM");
    expect(await slow).toEqual({ slow: true });
    expect(await proc.exited).toBe(0);
    expect(existsSync(marker) && readFileSync(marker, "utf8")).toBe("yes");
  } finally {
    proc.kill("SIGKILL");
  }
}, 30_000);
