// Builds `portfolio/` with `optz build` and emits a Vercel Build Output API v3
// directory at `<repo>/.vercel/output`:
//   - Static HTML pages, assets, OG images, sitemap, robots, llms.txt, and
//     prerendered API routes are served directly from Vercel's Edge CDN.
//   - Live API routes (/api/status) and the Streamable HTTP MCP server (/mcp)
//     run in a single bundled Node.js serverless function backed by `optz`'s
//     shared request handler (`createApp`).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { codeLiteral } from "../../framework/src/code-literal";
import { parseManifest } from "../../framework/src/manifest";
import { resolveConfig, type Config } from "../../framework/src/types";

const repoRoot = resolve(import.meta.dir, "../..");
const portfolioRoot = join(repoRoot, "portfolio");
const frameworkSrc = join(repoRoot, "framework/src");

// 1. Run `optz build` inside `portfolio/`.
const buildProc = Bun.spawnSync([process.execPath, "run", "build"], {
  cwd: portfolioRoot,
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...process.env, NODE_ENV: "production" },
});
if (buildProc.exitCode !== 0) process.exit(buildProc.exitCode ?? 1);

const distDir = join(portfolioRoot, "dist");
const distStaticDir = join(distDir, "static");
const manifest = parseManifest(readFileSync(join(distDir, "manifest.json"), "utf8"));
const userConfigMod = (await import(pathToFileURL(join(portfolioRoot, "optz.config.ts")).href)) as { default?: Config };
const config = resolveConfig(userConfigMod.default ?? {});

// 2. Prepare `<repo>/.vercel/output`.
const vercelOut = join(repoRoot, ".vercel/output");
const outStatic = join(vercelOut, "static");
const funcDir = join(vercelOut, "functions/__optz.func");
const funcStaticDir = join(funcDir, "static");

rmSync(vercelOut, { recursive: true, force: true });
mkdirSync(outStatic, { recursive: true });
mkdirSync(funcStaticDir, { recursive: true });

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function toPosix(p: string): string {
  return p.split("\\").join("/");
}

function copyFile(src: string, dest: string) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

// 3. Populate `.vercel/output/static` and build `overrides` for clean URLs & prerendered APIs.
const overrides: Record<string, { path?: string; contentType?: string }> = {};
const pagePaths = new Set<string>();

for (const file of walk(distStaticDir)) {
  if (file.endsWith(".br") || file.endsWith(".gz")) continue;
  const rel = toPosix(relative(distStaticDir, file));

  // Prerendered API bodies are mapped explicitly below from `manifest.apiStatic`.
  if (rel.startsWith("_optz/api/")) continue;

  // Copy HTML pages into the function bundle too so `/mcp` (`search_pages`, `read_page`)
  // can index and read every rendered page.
  if (rel.endsWith(".html")) {
    copyFile(file, join(funcStaticDir, rel));
  }

  if (rel === "index.html") {
    copyFile(file, join(outStatic, "index.html"));
    pagePaths.add("/");
    continue;
  }

  if (rel === "404.html") {
    copyFile(file, join(outStatic, "404.html"));
    continue;
  }

  // Nested pages (`lab/index.html`, `docs/index.html`, `docs/framework/index.html`):
  // emit `<slug>.html` and override its URL path to `<slug>` so clean URLs return 200
  // with zero trailing-slash redirects and no file/directory collisions (`/docs` + `/docs/*`).
  if (rel.endsWith("/index.html")) {
    const urlSlug = rel.slice(0, -"/index.html".length);
    const flatFile = `${urlSlug}.html`;
    copyFile(file, join(outStatic, flatFile));
    overrides[flatFile] = { path: urlSlug, contentType: "text/html; charset=utf-8" };
    pagePaths.add(`/${urlSlug}`);
    continue;
  }

  copyFile(file, join(outStatic, rel));
  if (rel === "_optz/speculation.json") {
    overrides[rel] = { contentType: "application/speculationrules+json" };
  }
}

// Map prerendered API responses (`/api/blog`, `/api/docs`, `/api/docs-markdown/[slug]`)
// straight onto Vercel's static CDN with their exact content types and cache headers.
const apiHeaderRoutes: Array<{ src: string; methods: string[]; headers: Record<string, string>; continue: true }> = [];
for (const [apiPath, entry] of Object.entries(manifest.apiStatic ?? {})) {
  const srcFile = join(distStaticDir, entry.file.replace(/^\//, ""));
  if (!existsSync(srcFile)) throw new Error(`Missing prerendered API body for ${apiPath}: ${entry.file}`);
  const cleanApiPath = apiPath.replace(/^\//, "");
  const targetRel = `_prerender/${cleanApiPath}.body`;
  copyFile(srcFile, join(outStatic, targetRel));
  overrides[targetRel] = { path: cleanApiPath, contentType: entry.type };
  if (entry.headers) {
    const hdrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(entry.headers)) {
      if (k.toLowerCase() !== "vary") hdrs[k] = v;
    }
    if (Object.keys(hdrs).length) {
      const escaped = apiPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      apiHeaderRoutes.push({ src: `^${escaped}$`, methods: ["GET", "HEAD"], headers: hdrs, continue: true });
    }
  }
}

// 4. Bundle the runtime serverless function (`__optz.func`) for live API routes (`/api/status`)
//    and the MCP endpoint (`/mcp`).
const serverModules = new Set<string>();
const staticApiModules = new Set<string>();
for (const r of manifest.routes) {
  if (r.kind !== "api") continue;
  const file = toPosix(r.file);
  if (r.prerendered) {
    const mod = await import(pathToFileURL(join(portfolioRoot, file)).href);
    if (!["POST", "PUT", "PATCH", "DELETE", "OPTIONS"].some((method) => typeof mod[method] === "function")) {
      staticApiModules.add(file);
      continue;
    }
  }
  serverModules.add(file);
}
for (const f of manifest.mcp ?? []) serverModules.add(toPosix(f));
for (const f of ["app/middleware.ts", "app/middleware.tsx", "app/middleware.js"]) {
  if (existsSync(join(portfolioRoot, f))) {
    serverModules.add(f);
    break;
  }
}

// Normalize manifest file paths to POSIX slashes so lookups match on every OS.
const normalizedManifest = {
  ...manifest,
  routes: manifest.routes.map((r) => ({
    ...r,
    file: toPosix(r.file),
    layouts: r.layouts.map(toPosix),
    error: r.error ? toPosix(r.error) : undefined,
    loading: r.loading ? toPosix(r.loading) : undefined,
    og: r.og ? toPosix(r.og) : undefined,
  })),
  notFound: manifest.notFound ? toPosix(manifest.notFound) : undefined,
  rootLayouts: manifest.rootLayouts.map(toPosix),
  mcp: manifest.mcp?.map(toPosix),
};

const genDir = join(portfolioRoot, ".optz/gen/vercel");
mkdirSync(genDir, { recursive: true });
const entryTs = join(genDir, "entry.ts");

const moduleLoaders = [
  ...[...serverModules].map((file) => `  ${codeLiteral(file)}: () => import(${codeLiteral(join(portfolioRoot, file))}),`),
  // The CDN serves the built GET/HEAD representations. The function only needs
  // to report allowed methods (or 404 for a path with no built representation).
  ...[...staticApiModules].map((file) => `  ${codeLiteral(file)}: async () => ({ GET: () => new Response(null, { status: 404 }) }),`),
].join("\n");
const mwFile = [...serverModules].find((f) => f.startsWith("app/middleware.")) ?? "";

const entrySource = `import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { BodyLimitError, BodyTimeoutError, readBody } from ${codeLiteral(join(frameworkSrc, "body.ts"))};
import { createApp, middlewareFrom } from ${codeLiteral(join(frameworkSrc, "handler.ts"))};
import { cacheFor, fnv, typeOf, type StaticEntry } from ${codeLiteral(join(frameworkSrc, "static.ts"))};
import { resolveConfig } from ${codeLiteral(join(frameworkSrc, "types.ts"))};
import userConfig from ${codeLiteral(join(portfolioRoot, "optz.config.ts"))};

process.env.NODE_ENV ??= "production";

const manifest = ${codeLiteral(normalizedManifest)};
const config = resolveConfig(userConfig as never);
const modules: Record<string, () => Promise<unknown>> = {
${moduleLoaders}
};

const load = (f: string) => {
  const key = f.split("\\\\").join("/");
  const m = modules[key];
  if (!m) throw new Error("optz: module not in Vercel bundle: " + key);
  return m();
};

function loadHtmlFiles(): Map<string, StaticEntry> {
  const dir = join(fileURLToPath(new URL(".", import.meta.url)), "static");
  const map = new Map<string, StaticEntry>();
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, entry.name);
      if (entry.isDirectory()) { walk(f); continue; }
      const url = "/" + relative(dir, f).split("\\\\").join("/");
      const body = new Uint8Array(readFileSync(f));
      map.set(url, {
        body,
        type: typeOf(url),
        etag: '"' + fnv(body) + '"',
        cache: cacheFor(url),
      });
    }
  };
  if (existsSync(dir)) walk(dir);
  return map;
}

const mwFile = ${codeLiteral(mwFile)};
let appPromise: ReturnType<typeof createApp> | undefined;
const files = new Map<string, StaticEntry>();
const mcpPath = config.mcp?.path ?? "/mcp";
let mcpPagesLoaded = false;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const middleware = config.features.middleware && mwFile
        ? middlewareFrom((await load(mwFile)) as Parameters<typeof middlewareFrom>[0])
        : [];
      return createApp({
        manifest: manifest as never,
        config,
        files,
        middleware,
        platform: { load, hash: fnv },
      });
    })().catch((error) => {
      appPromise = undefined;
      throw error;
    });
  }
  return appPromise;
}

async function boundedBody(req: IncomingMessage): Promise<Uint8Array> {
  const limit = config.server.maxRequestBodySize;
  if (Number(req.headers["content-length"] ?? 0) > limit) throw new BodyLimitError("request body too large");
  const iterator = req.iterator({ destroyOnReturn: false });
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await iterator.next();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel() {
      // Drain the remaining input without destroying the socket before sending 413.
      req.resume();
      void iterator.return?.().catch(() => {});
    },
  }, { highWaterMark: 0 });
  return readBody(stream, limit);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const method = req.method ?? "GET";
  const proto = req.headers["x-forwarded-proto"]?.toString().split(",")[0]?.trim() === "http" ? "http" : "https";
  const host = (req.headers["x-forwarded-host"] ?? req.headers.host)?.toString().split(",")[0]?.trim() || "localhost";
  const path = req.url?.startsWith("/") ? req.url : "/";
  const controller = new AbortController();
  const abort = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", abort);

  try {
    const origin = new URL(proto + "://" + host).origin;
    const url = new URL(origin + path);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, value);
    }

    let body: Uint8Array | undefined;
    if (method !== "GET" && method !== "HEAD") {
      try { body = await boundedBody(req); }
      catch (error) {
        req.resume();
        // 408 for a slow upload, 413 for an oversized one, 400 when the client broke off mid-body.
        if (error instanceof BodyTimeoutError) res.writeHead(408).end("Request body timed out");
        else if (error instanceof BodyLimitError) res.writeHead(413).end("Request body too large");
        else res.writeHead(400).end("Request body could not be read");
        return;
      }
    }

    // API-only invocations avoid opening, reading or hashing the MCP page corpus.
    if (url.pathname === mcpPath && !mcpPagesLoaded) {
      for (const [file, entry] of loadHtmlFiles()) files.set(file, entry);
      mcpPagesLoaded = true;
    }
    const app = await getApp();
    const webRes = await app.fetch(new Request(url, { method, headers, body: body as BodyInit | undefined, signal: controller.signal }));

    res.statusCode = webRes.status;
    const setCookies = webRes.headers.getSetCookie();
    webRes.headers.forEach((value, key) => {
      if (key !== "set-cookie") res.setHeader(key, value);
    });
    if (setCookies.length) res.setHeader("set-cookie", setCookies);
    if (method === "HEAD" || !webRes.body) {
      res.end();
      void webRes.body?.cancel().catch(() => {});
      return;
    }
    await pipeline(webRes.body, res);
  } catch (error) {
    if (!controller.signal.aborted) console.error("optz: Vercel request failed", error);
    if (!res.headersSent && !res.destroyed) {
      for (const name of res.getHeaderNames()) res.removeHeader(name);
      res.writeHead(500).end("Internal server error");
    } else if (!res.destroyed) res.destroy();
  } finally {
    res.off("close", abort);
  }
}
`;

writeFileSync(entryTs, entrySource);

const bundleResult = await Bun.build({
  entrypoints: [entryTs],
  outdir: funcDir,
  naming: "index.mjs",
  target: "node",
  format: "esm",
  minify: true,
  external: ["sharp", "satori", "@resvg/resvg-js"],
  define: { "process.env.NODE_ENV": codeLiteral("production") },
});
if (!bundleResult.success) {
  throw new AggregateError(bundleResult.logs, "Vercel function bundle failed");
}

writeFileSync(
  join(funcDir, ".vc-config.json"),
  JSON.stringify(
    {
      runtime: "nodejs22.x",
      handler: "index.mjs",
      launcherType: "Nodejs",
      supportsResponseStreaming: true,
    },
    null,
    2,
  ) + "\n",
);

// 5. Emit `.vercel/output/config.json` matching `portfolio/app/middleware.ts` & `optz.config.ts`.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

const htmlCache = config.server.cdnMaxAge
  ? `public, max-age=0, s-maxage=${config.server.cdnMaxAge}, stale-while-revalidate=86400`
  : "no-cache";

const hasSpeculation = existsSync(join(outStatic, "_optz/speculation.json"));
const htmlHeaders: Record<string, string> = {
  "Content-Security-Policy": CSP,
  "X-Frame-Options": "DENY",
  "Cache-Control": htmlCache,
  ...(hasSpeculation ? { "Speculation-Rules": '"/_optz/speculation.json"' } : {}),
};

// Match every built HTML page path exactly so only real pages receive `Speculation-Rules`
// and CDN HTML caching (404s receive `no-cache` below).
const escapeRoute = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapedPages = [...pagePaths].sort().map(escapeRoute);
const pageRegex = `^(?:${escapedPages.join("|")})$`;

const vercelConfig = {
  version: 3,
  routes: [
    // Strip trailing slashes (except root `/`) to match `optz`'s canonical URLs.
    {
      // Non-empty segments only, so "//evil.com/" never becomes a protocol-relative redirect.
      src: "^/((?:[^/]+/)*[^/]+)/$",
      headers: { Location: "/$1" },
      status: 308,
    },
    // Fingerprinted assets: immutable long-lived CDN cache.
    {
      src: "^/assets/(.*)$",
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
      continue: true,
    },
    // Baseline security headers on all non-asset responses (mirrors `app/middleware.ts`).
    {
      src: "^(?!/assets/).*$",
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
      },
      continue: true,
    },
    // Strict CSP, clickjacking protection, Speculation-Rules and CDN caching on HTML pages.
    {
      src: pageRegex,
      headers: htmlHeaders,
      continue: true,
    },
    ...Object.entries(manifest.redirects).map(([path, redirect]) => ({
      src: `^${escapeRoute(path)}$`,
      methods: ["GET", "HEAD"],
      headers: { Location: redirect.location },
      status: redirect.status,
    })),
    // Mutations reach the runtime even when that path has a prerendered GET body.
    { src: "^/api(?:/.*)?$", methods: ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"], dest: "/__optz" },
    ...apiHeaderRoutes,
    // Serve static pages, assets, OG images, sitemap, robots, and prerendered APIs from CDN.
    { handle: "filesystem" },
    // Live API routes (`/api/status`) and MCP server (`/mcp`).
    { src: "^/api(?:/.*)?$", dest: "/__optz" },
    { src: "^/mcp$", dest: "/__optz" },
    // Everything else: static 404 page with security headers and no CDN caching.
    {
      src: "^/.*$",
      status: 404,
      dest: "/404.html",
      headers: {
        "Content-Security-Policy": CSP,
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Cache-Control": "no-cache",
      },
    },
  ],
  overrides,
};

writeFileSync(join(vercelOut, "config.json"), JSON.stringify(vercelConfig, null, 2) + "\n");

console.log(
  `vercel: emitted .vercel/output (${pagePaths.size} pages, ${Object.keys(manifest.apiStatic ?? {}).length} prerendered APIs, ${serverModules.size} function modules)`,
);
