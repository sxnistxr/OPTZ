// The dev error overlay: build and render errors in the browser, with the file, line and
// source, kept live until the next build.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { serveBuildError } from "../src/dev";
import { overlayPage, toOverlayError } from "../src/dev-overlay";
import { createApp } from "../src/handler";
import { compilePattern } from "../src/match";
import type { Manifest } from "../src/manifest";
import { bunPlatform } from "../src/server";
import { resolveConfig } from "../src/types";

const root = join(import.meta.dir, "../.tmp", `overlay-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = (f: string, s: string) => { mkdirSync(join(root, f, ".."), { recursive: true }); writeFileSync(join(root, f), s); };

test("a thrown error points at the first frame in the project, with its source lines", () => {
  file("app/lib/broken.ts", "export function load() {\n  const x = 1;\n  throw new Error('loader <failed>');\n}\n");
  const error = new Error("loader <failed>");
  error.stack = `Error: loader <failed>\n    at inner (${join(root, "node_modules/lib/index.js")}:1:1)\n    at load (${join(root, "app/lib/broken.ts")}:3:9)\n    at render (${join(import.meta.dir, "../src/render.tsx")}:10:1)`;
  const o = toOverlayError(error, root, "render");
  expect(o).toMatchObject({ kind: "render", message: "loader <failed>", file: "app/lib/broken.ts", line: 3, column: 9 });
  expect(o.frame!.find((l) => l.line === 3)!.text).toContain("throw new Error");
  const html = overlayPage(o, 42);
  expect(html).toContain("loader &#60;failed&#62;");
  expect(html).not.toContain("<failed>");
  expect(html).toContain('data-optz-build="42"');
  expect(html).toContain('<script type="module" src="/_optz/dev/overlay.js">');
});

test("a build error uses the bundler's position", () => {
  file("app/components/Bad.island.tsx", "export default function Bad() {\n  return <div>\n}\n");
  const err = Object.assign(new AggregateError([], "Bundle failed"), { errors: [{ message: "Unexpected }", position: { file: join(root, "app/components/Bad.island.tsx"), line: 3, column: 1 } }] });
  const o = toOverlayError(err, root, "build");
  // The bundler saw the island plugin's output; parsing the original file gives the line as written.
  expect(o).toMatchObject({ kind: "build", message: "Unexpected }", file: "app/components/Bad.island.tsx", line: 2 });
  expect(o.frame!.find((l) => l.line === 2)!.text).toBe("  return <div>");
  // A file that parses (the error is elsewhere) keeps the bundler's position.
  file("app/lib/ok.ts", "export const a = 1;\nexport const b = 2;\n");
  const kept = toOverlayError({ message: "Could not resolve", position: { file: join(root, "app/lib/ok.ts"), line: 2, column: 4 } }, root, "build");
  expect(kept).toMatchObject({ message: "Could not resolve", file: "app/lib/ok.ts", line: 2, column: 4 });
});

test("in dev, a render error answers with the overlay; in production, a plain 500", async () => {
  const manifest: Manifest = {
    version: 3, builtAt: 7, mode: "islands", entry: "/entry.js", css: [], islands: {}, rootLayouts: [], redirects: {}, slots: [], intercepts: [], actions: {}, fonts: [], apiStatic: {},
    routes: [{ pattern: "/boom", segments: compilePattern("/boom"), file: "page.tsx", kind: "page", render: "dynamic", hasLoader: true, layouts: [], preload: [] }],
  };
  const page = { loader: () => { throw new Error("no data"); }, default: () => React.createElement("p", null, "never") };
  for (const dev of [true, false]) {
    const app = await createApp({ manifest, config: resolveConfig({ features: { dynamic: true } }), files: new Map(), dev, platform: { ...bunPlatform(import.meta.dir, resolveConfig({})), load: async () => page } });
    const res = await app.fetch(new Request("http://site.test/boom"));
    const html = await res.text();
    expect(res.status).toBe(500);
    if (dev) {
      expect(html).toContain("Server error");
      expect(html).toContain("no data");
      expect(html).toContain("test/dev-overlay.test.ts");
      expect(html).toContain('data-optz-build="7"');
    } else {
      expect(html).not.toContain("no data");
      expect(html).toContain("Internal server error");
    }
  }
});

test("after a failed build, pages get the overlay and open pages get a build-error event", async () => {
  const server = serveBuildError({ kind: "build", message: "Unexpected }", file: "app/x.tsx", line: 3 }, { port: 0, hostname: "127.0.0.1" });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const page = await fetch(base + "/anything");
    expect([page.status, (await page.text()).includes("Build failed")]).toEqual([500, true]);
    const events = await fetch(base + "/_optz/dev/events");
    const reader = events.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(first.startsWith("event: build-error\n")).toBe(true);
    expect(JSON.parse(first.split("data: ")[1]).html).toContain("app/x.tsx:3");
    const script = await fetch(base + "/_optz/dev/overlay.js");
    expect([script.headers.get("content-type"), (await script.text()).includes("EventSource")]).toEqual(["text/javascript; charset=utf-8", true]);
  } finally {
    server.stop(true);
  }
});

test("optz dev shows a broken island as a build error, then serves the page once it's fixed", async () => {
  file("app/routes/index.tsx", 'import Bad from "../components/Bad.island";\nexport default function Home() { return <main><h1>home</h1><Bad /></main>; }\n');
  file("app/components/Bad.island.tsx", "export default function Bad() {\n  return <div>\n}\n");
  const port = 41000 + (process.pid % 20000);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "dev"], {
    cwd: root, env: { ...process.env, PORT: String(port), NODE_ENV: undefined }, stdout: "pipe", stderr: "pipe",
  });
  const page = async () => {
    for (let i = 0; i < 200; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
      if (res) return { status: res.status, html: await res.text() };
      await Bun.sleep(50);
    }
    throw new Error("dev server never answered");
  };
  try {
    const broken = await page();
    expect(broken.status).toBe(500);
    expect(broken.html).toContain("Build failed");
    expect(broken.html).toContain("Bad.island.tsx");
    file("app/components/Bad.island.tsx", "export default function Bad() {\n  return <div>fixed</div>;\n}\n");
    let fixed = broken;
    for (let i = 0; i < 100 && fixed.status !== 200; i++) { await Bun.sleep(100); fixed = await page(); }
    expect(fixed.status).toBe(200);
    expect(fixed.html).toContain("home");
  } finally {
    proc.kill("SIGKILL");
  }
}, 40_000);
