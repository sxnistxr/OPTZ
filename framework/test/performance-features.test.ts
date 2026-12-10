import { describe, expect, test } from "bun:test";
import { createApp, middlewareFrom } from "../src/handler";
import { compilePattern } from "../src/match";
import { nginxConfig } from "../src/nginx";
import { after, cookies } from "../src/server-api";
import { csrf, secureHeaders } from "../src/security";
import { resolveWorkerCount } from "../src/server";
import type { Manifest } from "../src/manifest";
import type { StaticEntry } from "../src/static";
import { resolveConfig } from "../src/types";

const htmlBytes = new TextEncoder().encode("<!doctype html><html><body><h1>OPTZ</h1></body></html>");
const apiBytes = new TextEncoder().encode(JSON.stringify({ ok: true }));

function makeManifest(): Manifest {
  return {
    version: 3,
    builtAt: Date.now() - 1000,
    mode: "islands",
    entry: "/assets/entry.js",
    css: [],
    islands: {},
    fonts: [],
    routes: [
      { kind: "page", pattern: "/", segments: compilePattern("/"), file: "app/routes/index.tsx", layouts: [], render: "static", hasLoader: false, preload: [] },
      { kind: "page", pattern: "/protected", segments: compilePattern("/protected"), file: "app/routes/protected.tsx", layouts: [], render: "static", hasLoader: false, preload: [] },
      { kind: "api", pattern: "/api/cached", segments: compilePattern("/api/cached"), file: "app/api/cached.ts", layouts: [], render: "dynamic", hasLoader: false, preload: [] },
      { kind: "api", pattern: "/api/ping", segments: compilePattern("/api/ping"), file: "app/api/ping.ts", layouts: [], render: "dynamic", hasLoader: false, preload: [] },
      { kind: "api", pattern: "/api/static", segments: compilePattern("/api/static"), file: "app/api/static.ts", layouts: [], render: "static", prerendered: true, hasLoader: false, preload: [] },
    ],
    intercepts: [],
    slots: [],
    rootLayouts: [],
    actions: {},
    redirects: {},
    apiStatic: {
      "/api/static": { file: "/_optz/api/api/static.json", type: "application/json", headers: { "cache-control": "public, max-age=60" } },
    },
  };
}

function makeFiles(withGz = true): Map<string, StaticEntry> {
  const gz = withGz ? Bun.gzipSync(htmlBytes) : undefined;
  const m = new Map<string, StaticEntry>();
  m.set("/index.html", { body: htmlBytes, gz, type: "text/html; charset=utf-8", etag: `"h1"`, cache: "no-cache" });
  m.set("/protected/index.html", { body: htmlBytes, gz, type: "text/html; charset=utf-8", etag: `"h2"`, cache: "no-cache" });
  m.set("/assets/logo.png", { body: new Uint8Array([1, 2, 3, 4]), type: "image/png", etag: `"p1"`, cache: "public, max-age=31536000, immutable" });
  m.set("/assets/app.js", { body: htmlBytes, gz, type: "text/javascript; charset=utf-8", etag: `"a1"`, cache: "public, max-age=31536000, immutable" });
  m.set("/_optz/api/api/static.json", { body: apiBytes, type: "application/json", etag: `"s1"`, cache: "public, max-age=60" });
  return m;
}

const modules: Record<string, unknown> = {
  "app/api/cached.ts": {
    cache: { maxAge: 60 },
    GET: () => Response.json({ cached: true }),
  },
  "app/api/ping.ts": {
    GET: () => Response.json({ ok: true }),
    POST: () => Response.json({ posted: true }),
  },
};

const platform = {
  load: async (f: string) => modules[f],
  hash: (b: Uint8Array | string) => Bun.hash(b).toString(36),
  gzip: (b: Uint8Array) => Bun.gzipSync(b as Uint8Array<ArrayBuffer>, { level: 6 }),
};

describe("high-throughput dispatch & native static routes", () => {
  test("folds secureHeaders() and safe-method csrf() without weakening middleware or CSRF security", async () => {
    const scopedAuth = middlewareFrom({
      matcher: ["/protected"],
      default: (ctx, next) => {
        if (ctx.request.headers.get("x-token") !== "ok") return new Response("Unauthorized", { status: 401 });
        return next();
      },
    });
    const app = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({ server: { nativeStatic: "all" } }),
      files: makeFiles(true),
      platform,
      middleware: [secureHeaders(), csrf("http://127.0.0.1"), ...scopedAuth],
    });

    // Folded headers on static, cached API, and uncached API
    const home = await app.fetch(new Request("http://127.0.0.1/"));
    expect(home.status).toBe(200);
    expect(home.headers.get("x-frame-options")).toBe("DENY");
    expect(home.headers.get("x-content-type-options")).toBe("nosniff");

    // Warm cached API hit preserves folded headers
    await app.fetch(new Request("http://127.0.0.1/api/cached"));
    const cachedHit = await app.fetch(new Request("http://127.0.0.1/api/cached"));
    expect(cachedHit.status).toBe(200);
    expect(cachedHit.headers.get("x-frame-options")).toBe("DENY");

    // Uncached API preserves folded headers on GET and still enforces CSRF on POST
    const ping = await app.fetch(new Request("http://127.0.0.1/api/ping"));
    expect(ping.status).toBe(200);
    expect(ping.headers.get("x-frame-options")).toBe("DENY");
    const badPost = await app.fetch(new Request("http://127.0.0.1/api/ping", { method: "POST", headers: { origin: "https://evil.example" } }));
    expect(badPost.status).toBe(403);
    const okPost = await app.fetch(new Request("http://127.0.0.1/api/ping", { method: "POST", headers: { origin: "http://127.0.0.1" } }));
    expect(okPost.status).toBe(200);

    // Scoped dynamic middleware still protects /protected and gets outer secureHeaders on 401 & 200
    const denied = await app.fetch(new Request("http://127.0.0.1/protected"));
    expect(denied.status).toBe(401);
    expect(denied.headers.get("x-frame-options")).toBe("DENY");
    const allowed = await app.fetch(new Request("http://127.0.0.1/protected", { headers: { "x-token": "ok" } }));
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("x-frame-options")).toBe("DENY");

    // Hashed assets skip middleware (no X-Frame-Options)
    const asset = await app.fetch(new Request("http://127.0.0.1/assets/logo.png"));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("x-frame-options")).toBeNull();
  });

  test("nativeStatic modes register eligible routes", async () => {
    const scopedAuth = middlewareFrom({ matcher: ["/protected"], default: (_c, next) => next() });

    const autoApp = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({ server: { nativeStatic: "auto" } }),
      files: makeFiles(true),
      platform,
      middleware: [secureHeaders(), ...scopedAuth],
    });
    // auto promotes uncompressed assets & uncompressed static routes, keeps compressed ones in fetchSync
    expect(autoApp.nativeRoutes?.["/assets/logo.png"]).toBeDefined();
    expect(autoApp.nativeRoutes?.["/assets/app.js"]).toBeUndefined();
    expect(autoApp.nativeRoutes?.["/api/static"]).toBeDefined();
    expect(autoApp.nativeRoutes?.["/"]).toBeUndefined();
    expect(autoApp.nativeRoutes?.["/protected"]).toBeUndefined();

    const allApp = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({ server: { nativeStatic: "all" } }),
      files: makeFiles(true),
      platform,
      middleware: [secureHeaders(), csrf("http://127.0.0.1"), ...scopedAuth],
    });
    expect(allApp.nativeRoutes?.["/"]).toBeDefined();
    expect(allApp.nativeRoutes?.["/assets/app.js"]).toBeDefined();
    expect(allApp.nativeRoutes?.["/api/static"]).toBeDefined();
    expect(allApp.nativeRoutes?.["/protected"]).toBeUndefined();

    const offApp = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({ server: { nativeStatic: false } }),
      files: makeFiles(true),
      platform,
    });
    expect(offApp.nativeRoutes).toBeUndefined();
  });

  test("Bun routes preserve encoding, credentials, conditional responses, and method dispatch", async () => {
    const app = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({ server: { nativeStatic: "all" } }),
      files: makeFiles(true),
      platform,
      middleware: [secureHeaders()],
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      routes: app.nativeRoutes,
      fetch: (req: Request) => app.fetchSync(req),
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const rGet = await fetch(`${base}/?utm=1`);
      expect(rGet.status).toBe(200);
      expect(rGet.headers.get("x-frame-options")).toBe("DENY");
      expect(await rGet.text()).toContain("<h1>OPTZ</h1>");

      const rHead = await fetch(`${base}/`, { method: "HEAD" });
      expect(rHead.status).toBe(200);
      expect(await rHead.text()).toBe("");

      const r304 = await fetch(`${base}/`, { headers: { "If-None-Match": `"h1"` } });
      expect(r304.status).toBe(304);

      const compressed = await fetch(`${base}/`, { headers: { "Accept-Encoding": "gzip" } });
      expect(compressed.headers.get("content-encoding")).toBe("gzip");
      await compressed.text();
      const unavailable = await fetch(`${base}/assets/logo.png`, { headers: { "Accept-Encoding": "identity;q=0" } });
      expect(unavailable.status).toBe(406);
      const signedIn = await fetch(`${base}/api/static`, { headers: { Cookie: "session=present" } });
      expect(signedIn.headers.get("cache-control")).toBe("private, no-store");
      const canonical = await fetch(`${base}/api/static/`, { redirect: "manual" });
      expect(canonical.status).toBe(308);

      const rPost = await fetch(`${base}/`, { method: "POST" });
      expect(rPost.status).toBe(405);
    } finally {
      server.stop(true);
    }
  });

  test("native prerendered APIs pick up the regenerated snapshot even with clock skew", async () => {
    let regenerated = 0;
    const manifest = makeManifest();
    manifest.builtAt = Date.now() + 60_000;
    const app = await createApp({
      manifest,
      config: resolveConfig({ server: { nativeStatic: "all" } }),
      files: makeFiles(),
      platform: { ...platform, load: async () => ({ GET: () => Response.json({ revision: ++regenerated }) }) },
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", routes: app.nativeRoutes, fetch: (req) => app.fetchSync(req) });
    try {
      const get = async () => (await fetch(new URL("/api/static", server.url))).json();
      expect(await get()).toEqual({ ok: true });
      app.applyRevalidation({ paths: [{ path: "/api/static", prefix: false }], tags: [] });
      expect(await get()).toEqual({ ok: true });
      for (let i = 0; i < 400; i++) {
        if ((await get() as { revision?: number }).revision === 1) break;
        await Bun.sleep(5);
      }
      expect(await get()).toEqual({ revision: 1 });
      expect(regenerated).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("middleware cookies and after callbacks are applied once on static and API responses", async () => {
    let callbacks = 0;
    const app = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({}),
      files: makeFiles(),
      platform,
      middleware: [async (_ctx, next) => {
        const response = await next();
        cookies().set("visited", "yes");
        after(() => { callbacks++; });
        return response;
      }],
    });
    for (const path of ["/", "/api/ping"]) {
      const response = await app.fetch(new Request("http://127.0.0.1" + path));
      expect(response.headers.getSetCookie()).toHaveLength(1);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    for (let i = 0; i < 400 && callbacks < 2; i++) await Bun.sleep(5);
    expect(callbacks).toBe(2);
  });

  test("raw loader header reads stay private and still negotiate the requested encoding", async () => {
    const manifest = makeManifest();
    const route = manifest.routes.find((entry) => entry.pattern === "/protected")!;
    route.render = "dynamic";
    route.hasLoader = true;
    const app = await createApp({
      manifest,
      config: resolveConfig({ cache: { default: { maxAge: 60 } } }),
      files: makeFiles(),
      platform: { ...platform, load: async () => ({
        loader: ({ request }: { request: Request }) => request.headers.get("x-segment"),
        default: ({ data }: { data: string }) => data,
      }) },
    });
    for (const segment of ["first", "second"]) {
      const response = await app.fetch(new Request("http://127.0.0.1/protected", {
        headers: { "x-segment": segment, "accept-encoding": "gzip, identity;q=0" },
      }));
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await response.arrayBuffer())))).toContain(segment);
    }
    expect(app.cache?.stats.entries).toBe(0);
  });

  test("changing the middleware policy URL does not change the dispatch URL", async () => {
    const app = await createApp({
      manifest: makeManifest(),
      config: resolveConfig({}),
      files: makeFiles(),
      platform,
      middleware: [({ url }, next) => { url.pathname = "/api/cached"; return next(); }],
    });
    const response = await app.fetch(new Request("http://127.0.0.1/api/ping"));
    expect(await response.json()).toEqual({ ok: true });
  });

  test("nginxConfig supports multi-worker upstreams and resolveWorkerCount handles auto/numeric", () => {
    const cfg = resolveConfig({});
    // nginxConfig reads PORT first; keep the expected 3001 base whatever the shell exports.
    const savedPort = process.env.PORT;
    delete process.env.PORT;
    let conf: string;
    try { conf = nginxConfig(cfg, { distDir: "/srv/app/dist", workers: 4 }); }
    finally { if (savedPort !== undefined) process.env.PORT = savedPort; }
    expect(conf).toContain("server 127.0.0.1:3001;");
    expect(conf).toContain("server 127.0.0.1:3004;");
    expect(conf).toContain("keepalive 128;");
    expect(resolveWorkerCount(undefined)).toBe(1);
    expect(resolveWorkerCount(4)).toBe(4);
    expect(resolveWorkerCount("auto")).toBeGreaterThanOrEqual(1);
  });
});
