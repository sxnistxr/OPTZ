import { expect, test } from "bun:test";
import { ResponseCache } from "../src/cache";
import { createApp } from "../src/handler";
import { compilePattern } from "../src/match";
import type { Manifest } from "../src/manifest";
import { resolveConfig, type Config, type Middleware } from "../src/types";

const manifest = (): Manifest => ({ version: 3, builtAt: Date.now(), mode: "islands", entry: "/entry.js", css: [],
  routes: [{ pattern: "/api/lang", segments: compilePattern("/api/lang"), file: "lang.ts", kind: "api", render: "dynamic", hasLoader: false, layouts: [], preload: [] }],
  islands: {}, rootLayouts: [], redirects: {}, slots: [], intercepts: [], actions: {}, fonts: [], apiStatic: {} });
const request = (path: string, init?: RequestInit) => new Request("https://site.test" + path, init);
const make = (config: Config = {}, middleware: Middleware[] = []) => createApp({
  manifest: manifest(), config: resolveConfig(config), middleware, files: new Map(),
  platform: { load: async () => ({
    cache: { maxAge: 60 },
    GET: ({ request, locals }: { request: Request; locals: Record<string, unknown> }) =>
      new Response(String(locals.user ?? request.headers.get("accept-language"))),
  }) },
});

test("a cached API that reads a raw request header without Vary never serves one visitor's answer to another", async () => {
  const app = await make();
  const en = await app.fetch(request("/api/lang", { headers: { "accept-language": "en" } }));
  expect(await en.text()).toBe("en");
  const fr = await app.fetch(request("/api/lang", { headers: { "accept-language": "fr" } }));
  expect(await fr.text()).toBe("fr");
});

test("API answers built from middleware locals stay private when the response cache is off", async () => {
  const fromKey: Middleware = async (ctx, next) => { ctx.locals.user = ctx.request.headers.get("x-api-key") ?? "anon"; return next(); };
  const app = await make({ features: { cache: false } }, [fromKey]);
  const res = await app.fetch(request("/api/lang", { headers: { "x-api-key": "alice" } }));
  expect(await res.text()).toBe("alice");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
});

test("trailing-slash redirects never leave the site", async () => {
  const app = await make();
  for (const path of ["//evil.com/", "///evil.com//", "/docs/"]) {
    const res = await app.fetch(request(path));
    expect(res.status).toBe(308);
    const location = res.headers.get("location")!;
    expect(location.startsWith("/")).toBe(true);
    expect(location.startsWith("//")).toBe(false);
  }
});

test("a signed revalidation from a peer host is relayed to this host's sibling workers", async () => {
  const secret = "peer-secret";
  const app = await make({ revalidation: { secret } } as Config);
  const relayed: unknown[] = [];
  app.setRevalidationListener((change) => relayed.push(change));
  const body = JSON.stringify({ at: Date.now(), change: { paths: [{ path: "/api/lang", prefix: false }], tags: ["t"] } });
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const res = await app.fetch(request("/_optz/revalidate", { method: "POST", headers: { "Content-Type": "application/json", "X-Optz-Signature": sig }, body }));
  expect(res.status).toBe(200);
  expect(relayed).toEqual([{ paths: [{ path: "/api/lang", prefix: false }], tags: ["t"] }]);
});
test("a stale entry shared by clients with different headers gets one background refresh", async () => {
  const c = new ResponseCache(10, 1 << 20);
  let renders = 0;
  const get = (ua: string) => c.handle(new Request("https://site.test/", { headers: { "user-agent": ua } }), "k", { maxAge: 0.01, staleWhileRevalidate: 60 }, async () => {
    renders++; await Bun.sleep(20); return new Response("v" + renders);
  });
  await get("a");
  await Bun.sleep(20);
  await Promise.all(["b", "c", "d", "e"].map(get));
  await Bun.sleep(40);
  expect(renders).toBe(2);
});

test("nginx upstreams follow the server's platform, not the machine generating the config", async () => {
  const { nginxConfig } = await import("../src/nginx");
  const savedPort = process.env.PORT;
  delete process.env.PORT;
  try {
    const four = resolveConfig({ server: { workers: 4 } });
    const upstreams = (conf: string) => conf.match(/server 127\.0\.0\.1:\d+;/g) ?? [];
    // Linux workers share port 3001 through SO_REUSEPORT: one upstream, whatever runs the generator.
    expect(upstreams(nginxConfig(four, { distDir: "/srv/dist" }))).toEqual(["server 127.0.0.1:3001;"]);
    expect(upstreams(nginxConfig(four, { distDir: "/srv/dist", platform: "linux" }))).toHaveLength(1);
    // Elsewhere each worker has its own port.
    expect(upstreams(nginxConfig(four, { distDir: "/srv/dist", platform: "darwin" }))).toEqual(
      ["server 127.0.0.1:3001;", "server 127.0.0.1:3002;", "server 127.0.0.1:3003;", "server 127.0.0.1:3004;"]);
    // An explicit --workers count always wins.
    expect(upstreams(nginxConfig(four, { distDir: "/srv/dist", workers: 2 }))).toHaveLength(2);
    // "auto" on another platform can't know the server's cores: ask for --workers instead of guessing.
    const auto = resolveConfig({ server: { workers: "auto" } });
    const other = process.platform === "win32" ? "darwin" : "win32";
    expect(() => nginxConfig(auto, { distDir: "/srv/dist", platform: other })).toThrow("--workers");
    expect(upstreams(nginxConfig(auto, { distDir: "/srv/dist", platform: "linux" }))).toHaveLength(1);
  } finally {
    if (savedPort !== undefined) process.env.PORT = savedPort;
  }
});

test("a visitor who disconnects mid-render never leaves a half-rendered page in the shared cache", async () => {
  const { Suspense, createElement, use } = await import("react");
  let release!: () => void;
  const slow = new Promise<string>((resolve) => { release = () => resolve("loaded"); });
  const Slow = () => createElement("p", null, use(slow));
  const page = { pattern: "/slow", segments: compilePattern("/slow"), file: "slow.tsx", kind: "page" as const, render: "dynamic" as const, hasLoader: false, layouts: [], preload: [] };
  const app = await createApp({
    manifest: { ...manifest(), routes: [page] }, config: resolveConfig({}), middleware: [], files: new Map(),
    platform: { load: async () => ({
      cache: { maxAge: 60 },
      default: () => createElement(Suspense, { fallback: createElement("p", null, "loading") }, createElement(Slow)),
    }) },
  });

  // The first visitor leaves while the Suspense boundary is still pending.
  const visitor = new AbortController();
  const first = app.fetch(request("/slow", { signal: visitor.signal }));
  await Bun.sleep(10);
  visitor.abort();
  await Bun.sleep(10);
  release();
  await first.catch(() => {});

  // The next visitor gets the cached page, and it must be the complete one.
  const second = await app.fetch(request("/slow"));
  const html = await second.text();
  expect(html).toContain("loaded");
  expect(html).not.toContain("loading");
});
