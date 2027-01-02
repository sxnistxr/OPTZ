// optz build --target vercel: static files on the CDN with the server's headers, gated files
// kept off it, and one Node.js function for everything that runs code.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { build } from "../src/build";
import { compilePattern } from "../src/match";
import { resolveConfig } from "../src/types";
import { buildVercel, patternRegex } from "../src/vercel";

// Inside the repo, so "optz" and React resolve from the workspace.
const base = join(import.meta.dir, "../.tmp", `vercel-${process.pid}`);
afterAll(() => rmSync(base, { recursive: true, force: true }));

function app(name: string, files: Record<string, string>) {
  const root = join(base, name);
  for (const [f, s] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), s);
  }
  return root;
}

const common = {
  "app/routes/index.tsx": "export default function Home() { return <h1>home</h1>; }\n",
  "app/routes/docs/index.tsx": "export default function Docs() { return <h1>docs</h1>; }\n",
  "app/routes/docs/intro.tsx": "export default function Intro() { return <h1>intro</h1>; }\n",
  "app/routes/private.tsx": "export default function Private() { return <h1>secret</h1>; }\n",
  "app/api/hello.ts": 'export const prerender = true;\nexport const GET = () => Response.json({ hello: "world" });\n',
  "app/api/live.ts": "export const GET = () => Response.json({ now: 1 });\n",
  "app/middleware.ts": `import { defineMiddleware } from "optz";
export default defineMiddleware(async (ctx, next) => {
  if (ctx.url.pathname === "/private" && !ctx.request.headers.get("cookie")?.includes("member=1")) return new Response("Forbidden", { status: 403 });
  const res = await next();
  res.headers.set("X-Test", "mw");
  if (res.headers.get("Content-Type")?.startsWith("text/html")) res.headers.set("Content-Security-Policy", "default-src 'self'");
  return res;
});
`,
  "public/robots.txt": "User-agent: *\n",
};

async function serve(func: string, run: (base: string) => Promise<void>) {
  const { default: handler } = await import(join(func, "index.mjs"));
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { server.close(); }
}

type Route = { src?: string; dest?: string; status?: number; handle?: string; methods?: string[]; headers?: Record<string, string>; continue?: boolean };
const headersFor = (routes: Route[], path: string) => {
  const out: Record<string, string> = {};
  for (const r of routes) {
    if (r.handle) break;
    if (r.continue && r.src && (!r.methods || r.methods.includes("GET")) && new RegExp(r.src).test(path)) Object.assign(out, r.headers);
  }
  return out;
};

test("patternRegex covers params, rest and optional rest segments", () => {
  expect(patternRegex(compilePattern("/"))).toBe("^/$");
  expect(patternRegex(compilePattern("/blog/[slug]"))).toBe("^/blog/[^/]+$");
  expect(new RegExp(patternRegex(compilePattern("/files/[...path]"))).test("/files/a/b")).toBe(true);
  const optional = new RegExp(patternRegex(compilePattern("/docs/[[...page]]")));
  expect(["/docs", "/docs/a/b"].every((p) => optional.test(p))).toBe(true);
  expect(optional.test("/docsx")).toBe(false);
});

test("a static app: CDN files with the server's headers, gated pages and live APIs in the function", async () => {
  const root = app("static", common);
  const config = resolveConfig({});
  const manifest = await build({ root, config });
  const r = await buildVercel({ root, config, manifest });
  expect(r.catchAll).toBe(false);
  expect(r.gated).toEqual(["/private"]);
  const out = join(root, ".vercel/output");
  const cfg = JSON.parse(readFileSync(join(out, "config.json"), "utf8")) as { routes: Route[]; overrides: Record<string, { path?: string }> };

  // Clean URLs for nested pages, prerendered API bodies mapped onto their paths.
  for (const f of ["index.html", "docs.html", "docs/intro.html", "robots.txt", "_prerender/api/hello.body"]) expect(existsSync(join(out, "static", f))).toBe(true);
  expect(cfg.overrides["docs.html"].path).toBe("docs");
  expect(cfg.overrides["docs/intro.html"].path).toBe("docs/intro");
  expect(cfg.overrides["_prerender/api/hello.body"].path).toBe("api/hello");

  // Middleware's 403 means the file never reaches the CDN.
  expect(existsSync(join(out, "static/private.html"))).toBe(false);
  expect(existsSync(join(out, "functions/__optz.func/static/private/index.html"))).toBe(true);
  const gatedRoute = cfg.routes.findIndex((x) => x.dest === "/__optz" && x.src?.includes("private"));
  expect(gatedRoute).toBeGreaterThan(-1);
  expect(gatedRoute).toBeLessThan(cfg.routes.findIndex((x) => x.handle === "filesystem"));

  // Headers: what the handler (with middleware) answers for each built path.
  expect(headersFor(cfg.routes, "/")).toMatchObject({ "x-test": "mw", "content-security-policy": "default-src 'self'", "cache-control": "no-cache" });
  expect(headersFor(cfg.routes, "/docs/intro")["x-test"]).toBe("mw");
  expect(headersFor(cfg.routes, "/api/hello")["x-test"]).toBe("mw");
  const assetRule = cfg.routes.find((x) => x.src === "^/assets/(.*)$");
  expect(assetRule?.headers?.["cache-control"]).toContain("immutable");
  expect(cfg.routes[0]).toMatchObject({ status: 308 });
  const last = cfg.routes.at(-1)!;
  // No app/routes/_404.tsx here, so Vercel's own 404 page; with one, dest is /404.html.
  expect(last).toMatchObject({ src: "^/.*$", status: 404 });
  expect(last.dest).toBeUndefined();
  expect(last.headers!["cache-control"]).toBe("no-cache");
  expect(cfg.routes.some((x) => x.dest === "/__optz" && x.src === "^/api(?:/.*)?$" && !x.methods)).toBe(true);

  const vc = JSON.parse(readFileSync(join(out, "functions/__optz.func/.vc-config.json"), "utf8"));
  expect(vc).toMatchObject({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs" });
  await serve(join(out, "functions/__optz.func"), async (url) => {
    expect((await fetch(url + "/api/live")).status).toBe(200);
    expect((await fetch(url + "/private")).status).toBe(403);
    const member = await fetch(url + "/private", { headers: { cookie: "member=1" } });
    expect([member.status, (await member.text()).includes("secret")]).toEqual([200, true]);
    expect((await fetch(url + "/api/hello", { method: "POST" })).status).toBe(405);
  });
}, 60_000);

test("an app with per-request pages sends every unmatched path to the function", async () => {
  const root = app("dynamic", {
    ...common,
    "app/routes/live.tsx": 'export const config = { render: "dynamic" } as const;\nexport default function Live() { return <h1>live page</h1>; }\n',
  });
  const config = resolveConfig({});
  const manifest = await build({ root, config });
  const r = await buildVercel({ root, config, manifest, outDir: "out/vercel" });
  expect(r.catchAll).toBe(true);
  const out = join(root, "out/vercel");
  const cfg = JSON.parse(readFileSync(join(out, "config.json"), "utf8")) as { routes: Route[] };
  expect(cfg.routes.at(-1)).toEqual({ src: "^/.*$", dest: "/__optz" });
  await serve(join(out, "functions/__optz.func"), async (url) => {
    const live = await fetch(url + "/live");
    expect([live.status, (await live.text()).includes("live page")]).toEqual([200, true]);
    expect(live.headers.get("x-test")).toBe("mw");
    expect((await fetch(url + "/missing")).status).toBe(404);
  });
}, 60_000);

test("ISR pages stay off the CDN, so the function's copy can regenerate", async () => {
  const root = app("isr", {
    ...common,
    "app/routes/news.tsx": `export const revalidate = 60;
export const tags = ["news"];
let n = 0;
export const loader = () => ({ n: ++n });
export default function News({ data }: { data: { n: number } }) { return <h1>news {data.n}</h1>; }
`,
  });
  const config = resolveConfig({});
  const manifest = await build({ root, config });
  const r = await buildVercel({ root, config, manifest, outDir: "out/vercel" });
  expect(r.gated).toContain("/news");
  const out = join(root, "out/vercel");
  expect(existsSync(join(out, "static/news.html"))).toBe(false);
  expect(existsSync(join(out, "static/docs.html"))).toBe(true);
  expect(existsSync(join(out, "functions/__optz.func/static/news/index.html"))).toBe(true);
  const cfg = JSON.parse(readFileSync(join(out, "config.json"), "utf8")) as { routes: Route[] };
  const toFunction = cfg.routes.find((route) => route.dest === "/__optz" && route.src && new RegExp(route.src).test("/news") && route.src !== "^/.*$");
  expect(toFunction).toBeDefined();
  await serve(join(out, "functions/__optz.func"), async (url) => {
    const res = await fetch(url + "/news");
    expect(res.status).toBe(200);
    expect((await res.text()).replace(/<!-- -->/g, "")).toMatch(/news \d+/);
  });
}, 60_000);
