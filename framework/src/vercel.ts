// `optz build --target vercel`: a Vercel Build Output API v3 directory (default
// <project>/.vercel/output) from a finished `optz build`.
//   - Pre-rendered pages, client shells, assets, OG images, sitemap, robots and prerendered API
//     responses are static files on Vercel's CDN, with clean URLs and no trailing-slash hops.
//   - Each of those responses gets the headers the optz server would send for it, middleware
//     included: the adapter asks the real request handler for every path at build time and
//     turns the answers into header routes. (Static responses can't vary per request on a CDN:
//     they get what an anonymous GET gets.)
//   - Everything that has to run code (live API routes, MCP, actions, dynamic and ISR pages)
//     goes to one bundled Node.js function backed by the same handler (`createApp`).
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { codeLiteral } from "./code-literal";
import { createApp } from "./handler";
import { outDirFor, type Manifest, type ManifestRoute } from "./manifest";
import { regenerable } from "./regenerable";
import type { Segment } from "./match";
import { bunPlatform, loadMiddleware, loadStatic } from "./server";
import type { ResolvedConfig } from "./types";

export interface VercelOptions {
  root: string;
  config: ResolvedConfig;
  manifest: Manifest;
  /** Where to write the output. Default <root>/.vercel/output. */
  outDir?: string;
  /** Node.js runtime for the function. Default "nodejs22.x". */
  runtime?: string;
}

export interface VercelResult {
  outDir: string;
  pages: number;
  prerenderedApis: number;
  functionModules: number;
  /** Every unmatched path goes to the function (dynamic, ISR or on-demand pages, slots). */
  catchAll: boolean;
  /** Built paths kept off the CDN: middleware doesn't answer them with a plain 200, or they
   *  regenerate (ISR). The function answers them. */
  gated: string[];
}

type Route = Record<string, unknown>;
type HeaderMap = Record<string, string>;

const toPosix = (p: string) => p.split("\\").join("/");
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MUTATIONS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
/** Same rule as the handler: the MCP endpoint exists when app/mcp has files or config.mcp is set. */
const MCP_ON = (config: ResolvedConfig, hasFiles: boolean) => !!config.features.mcp && (hasFiles || !!config.mcp);
// The CDN sets these itself (or they describe one particular body); everything else the handler
// answers with is kept.
// cache-tag and surrogate-key are purge hints for Cloudflare-style CDNs (server.cdnMaxAge);
// Vercel purges its CDN on every deploy instead.
const TRANSPORT = /^(?:connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade|content-type|content-encoding|content-length|content-range|accept-ranges|etag|last-modified|age|date|vary|set-cookie|cache-tag|surrogate-key)$/i;

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function copy(src: string, dest: string) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

/** A route pattern as a Vercel `src` regex. */
export function patternRegex(segments: Segment[]): string {
  let out = "";
  for (const s of segments) {
    if (s.kind === "static") out += "/" + escapeRegex(s.value);
    else if (s.kind === "param") out += "/[^/]+";
    else if (s.kind === "rest") out += "/.+";
    else out += "(?:/.+)?";
  }
  return `^${out || "/"}$`;
}

/** A concrete URL for a pattern, to ask the handler what it answers there. */
function samplePath(segments: Segment[]): string {
  const parts = segments.flatMap((s) => (s.kind === "static" ? [s.value] : s.kind === "optional" ? [] : ["optz-sample"]));
  return "/" + parts.join("/");
}

/** Pages that need the server at request time. */
export function needsServer(r: ManifestRoute): boolean {
  return r.kind === "page" && (r.render === "dynamic" || r.revalidate !== undefined || !!r.dynamicParams);
}

/** The headers a CDN copy should carry: what the handler answered, minus transport and body-specific ones. */
export function keepHeaders(headers: Headers): HeaderMap {
  const out: HeaderMap = {};
  headers.forEach((value, name) => {
    if (!TRANSPORT.test(name) && !name.startsWith("x-optz-")) out[name] = value;
  });
  return out;
}

const headerKey = (h: HeaderMap) => JSON.stringify(Object.entries(h).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function normalizeManifest(manifest: Manifest): Manifest {
  const route = (r: ManifestRoute): ManifestRoute => ({
    ...r,
    file: toPosix(r.file),
    layouts: r.layouts.map(toPosix),
    error: r.error ? toPosix(r.error) : undefined,
    loading: r.loading ? toPosix(r.loading) : undefined,
    og: r.og ? toPosix(r.og) : undefined,
  });
  return {
    ...manifest,
    routes: manifest.routes.map(route),
    intercepts: manifest.intercepts.map(route),
    slots: manifest.slots.map((s) => ({ ...s, layout: toPosix(s.layout), default: s.default && toPosix(s.default), routes: s.routes.map(route), intercepts: s.intercepts.map(route) })),
    notFound: manifest.notFound ? toPosix(manifest.notFound) : undefined,
    rootLayouts: manifest.rootLayouts.map(toPosix),
    actions: Object.fromEntries(Object.entries(manifest.actions).map(([id, a]) => [id, { ...a, file: toPosix(a.file) }])),
    mcp: manifest.mcp?.map(toPosix),
  };
}

/** Every project module the manifest can ask the handler to load. */
function allModules(m: Manifest): Set<string> {
  const files = new Set<string>();
  const route = (r: ManifestRoute) => {
    files.add(r.file);
    for (const l of r.layouts) files.add(l);
    for (const f of [r.error, r.loading, r.og]) if (f) files.add(f);
  };
  m.routes.forEach(route);
  m.intercepts.forEach(route);
  for (const s of m.slots) {
    files.add(s.layout);
    if (s.default) files.add(s.default);
    s.routes.forEach(route);
    s.intercepts.forEach(route);
  }
  if (m.notFound) files.add(m.notFound);
  for (const l of m.rootLayouts) files.add(l);
  for (const a of Object.values(m.actions)) files.add(a.file);
  for (const f of m.mcp ?? []) files.add(f);
  return files;
}

export async function buildVercel(opts: VercelOptions): Promise<VercelResult> {
  const { root, config } = opts;
  const manifest = normalizeManifest(opts.manifest);
  const distStatic = join(outDirFor(root), "static");
  if (!existsSync(join(outDirFor(root), "manifest.json"))) throw new Error("optz: no build found for the Vercel target. Run `optz build` first.");
  const outDir = resolve(root, opts.outDir ?? ".vercel/output");
  const outStatic = join(outDir, "static");
  const funcDir = join(outDir, "functions/__optz.func");
  const funcStatic = join(funcDir, "static");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outStatic, { recursive: true });
  mkdirSync(funcStatic, { recursive: true });

  const hasActions = Object.keys(manifest.actions).length > 0;
  const catchAll = manifest.routes.some(needsServer) || manifest.slots.some((s) => s.routes.some(needsServer)) || manifest.intercepts.some(needsServer);
  const mcpPath = config.mcp?.path ?? "/mcp";
  const hasMcp = !!manifest.mcp?.length;
  const mcpOn = MCP_ON(config, hasMcp);

  // ---- static files, clean URLs, prerendered APIs ----
  // Each entry is a URL the CDN may answer from a file: where it comes from and where it goes.
  interface Entry { path: string; src: string; rel: string; target: string; override?: { path?: string; contentType?: string }; page?: boolean; api?: boolean; asset?: boolean }
  const entries: Entry[] = [];
  for (const file of walk(distStatic)) {
    if (file.endsWith(".br") || file.endsWith(".gz")) continue;
    const rel = toPosix(relative(distStatic, file));
    if (rel.startsWith("_optz/api/")) continue; // mapped from manifest.apiStatic below
    if (rel.endsWith(".html") && (mcpOn || (catchAll && rel === "404.html"))) copy(file, join(funcStatic, rel));
    if (rel === "404.html") { copy(file, join(outStatic, rel)); continue; }
    if (rel === "index.html") { entries.push({ path: "/", src: file, rel, target: rel, page: true }); continue; }
    // Nested pages become <slug>.html served at /<slug>: 200 without a trailing-slash redirect,
    // and no file/directory clash between /docs and /docs/*.
    if (rel.endsWith("/index.html")) {
      const slug = rel.slice(0, -"/index.html".length);
      entries.push({ path: `/${slug}`, src: file, rel, target: `${slug}.html`, override: { path: slug, contentType: "text/html; charset=utf-8" }, page: true });
      continue;
    }
    entries.push({ path: `/${rel}`, src: file, rel, target: rel, asset: rel.startsWith("assets/"), override: rel === "_optz/speculation.json" ? { contentType: "application/speculationrules+json" } : undefined });
  }
  for (const [apiPath, entry] of Object.entries(manifest.apiStatic ?? {})) {
    const src = join(distStatic, entry.file.replace(/^\//, ""));
    if (!existsSync(src)) throw new Error(`optz: missing prerendered API body for ${apiPath}: ${entry.file}`);
    const clean = apiPath.replace(/^\//, "");
    entries.push({ path: apiPath, src, rel: entry.file.replace(/^\//, ""), target: `_prerender/${clean}.body`, override: { path: clean, contentType: entry.type }, api: true });
  }
  const shells = manifest.routes.filter((r) => r.kind === "page" && r.render === "client" && r.shell);

  // ---- the headers the server would send for each static response ----
  const app = await createApp({
    manifest: opts.manifest,
    config: { ...config, features: { ...config.features, cache: false } },
    files: loadStatic(distStatic),
    platform: bunPlatform(root, config),
    middleware: await loadMiddleware(root, config),
  });
  const ask = async (path: string): Promise<{ status: number; headers: HeaderMap }> => {
    const res = await app.fetch(new Request(`https://optz.build${path}`));
    void res.body?.cancel().catch(() => {});
    if (res.status === 200 && res.headers.has("set-cookie")) console.warn(`optz: vercel: ${path} sets a cookie; the CDN copy drops it`);
    return { status: res.status, headers: keepHeaders(res.headers) };
  };
  const groups = new Map<string, { headers: HeaderMap; srcs: string[] }>();
  const add = (src: string, headers: HeaderMap) => {
    if (!Object.keys(headers).length) return;
    const key = headerKey(headers);
    const g = groups.get(key) ?? { headers, srcs: [] };
    g.srcs.push(src);
    groups.set(key, g);
  };
  const overrides: Record<string, { path?: string; contentType?: string }> = {};
  const pagePaths = new Set<string>();
  const apiPaths: string[] = [];
  // Paths whose anonymous GET isn't a plain 200 (middleware refuses or redirects it): their files
  // stay off the CDN, where anyone could fetch them, and the function answers them instead.
  const gated: string[] = [];
  const assetHeaders = new Map<string, string[]>();
  // ISR pages (and APIs with revalidate or tags) change after the build: a CDN copy would serve the
  // build's version forever, so the function answers them from its own copy, which regenerates.
  const changing = regenerable(manifest, config);
  for (const e of entries) {
    if (changing(e.path)) {
      gated.push(e.path);
      copy(e.src, join(funcStatic, e.rel));
      continue;
    }
    const { status, headers } = await ask(e.path);
    if (status !== 200) {
      gated.push(e.path);
      copy(e.src, join(funcStatic, e.rel));
      continue;
    }
    copy(e.src, join(outStatic, e.target));
    if (e.override) overrides[e.target] = e.override;
    if (e.page) pagePaths.add(e.path);
    if (e.api) apiPaths.push(e.path);
    if (e.asset) {
      // Fingerprinted assets share one rule when they all answer alike (they skip middleware).
      const k = headerKey(headers);
      assetHeaders.set(k, [...(assetHeaders.get(k) ?? []), e.path]);
    } else add(escapeRegex(e.path), headers);
  }
  const routes: Route[] = [];
  routes.push({
    // Non-empty segments only, so "//evil.com/" never becomes a protocol-relative redirect.
    src: "^/((?:[^/]+/)*[^/]+)/$",
    headers: { Location: "/$1" },
    status: 308,
  });
  if (assetHeaders.size === 1) {
    const [[k]] = [...assetHeaders];
    const headers = Object.fromEntries(JSON.parse(k) as [string, string][]);
    if (Object.keys(headers).length) routes.push({ src: "^/assets/(.*)$", methods: ["GET", "HEAD"], headers, continue: true });
  } else {
    for (const [k, paths] of assetHeaders) for (const p of paths) add(escapeRegex(p), Object.fromEntries(JSON.parse(k) as [string, string][]));
  }
  for (const r of shells) add(patternRegex(r.segments).slice(1, -1), (await ask(samplePath(r.segments))).headers);
  // Longest alternations first doesn't matter for exact matches; sort for a stable diff.
  for (const g of [...groups.values()].sort((a, b) => headerKey(a.headers).localeCompare(headerKey(b.headers)))) {
    // GET and HEAD only: a POST to the same path is the function's to answer, with its own headers.
    routes.push({ src: `^(?:${g.srcs.sort().join("|")})$`, methods: ["GET", "HEAD"], headers: g.headers, continue: true });
  }
  for (const [path, redirect] of Object.entries(manifest.redirects)) {
    routes.push({ src: `^${escapeRegex(path)}$`, methods: ["GET", "HEAD"], headers: { Location: redirect.location }, status: redirect.status });
  }
  // Mutations reach the function even where a prerendered GET body exists.
  routes.push({ src: "^/api(?:/.*)?$", methods: MUTATIONS, dest: "/__optz" });
  if (hasActions) routes.push({ src: "^/_optz/action/.*$", dest: "/__optz" });
  if (gated.length) routes.push({ src: `^(?:${gated.map(escapeRegex).sort().join("|")})$`, dest: "/__optz" });
  routes.push({ handle: "filesystem" });
  // Client-rendered pages: one shell for every matching URL.
  for (const r of shells) routes.push({ src: patternRegex(r.segments), dest: r.shell });
  const notFound = await ask("/optz-vercel-missing-page");
  const notFoundHeaders = { ...notFound.headers, "cache-control": "no-cache" };
  routes.splice(routes.findIndex((r) => r.handle === "filesystem"), 0, { src: "^/404\\.html$", methods: ["GET", "HEAD"], headers: notFoundHeaders, continue: true });
  if (catchAll) {
    routes.push({ src: "^/.*$", dest: "/__optz" });
  } else {
    routes.push({ src: "^/api(?:/.*)?$", dest: "/__optz" });
    if (mcpOn) routes.push({ src: `^${escapeRegex(mcpPath)}$`, dest: "/__optz" });
    // A missing path is never cached at the CDN, so a page added by the next deploy shows at once.
    routes.push({ src: "^/.*$", status: 404, ...(existsSync(join(outStatic, "404.html")) ? { dest: "/404.html" } : {}), headers: notFoundHeaders });
  }

  // ---- the function ----
  const serverModules = new Set<string>();
  const staticApiModules = new Set<string>();
  if (catchAll) {
    for (const f of allModules(manifest)) serverModules.add(f);
  } else {
    for (const r of manifest.routes) {
      if (r.kind !== "api") continue;
      if (r.prerendered) {
        const mod = await import(pathToFileURL(join(root, r.file)).href);
        if (!MUTATIONS.some((method) => typeof mod[method] === "function")) {
          staticApiModules.add(r.file);
          continue;
        }
      }
      serverModules.add(r.file);
    }
    for (const f of manifest.mcp ?? []) serverModules.add(f);
    for (const a of Object.values(manifest.actions)) serverModules.add(a.file);
  }
  const mwFile = config.features.middleware ? ["app/middleware.ts", "app/middleware.tsx", "app/middleware.js"].find((f) => existsSync(join(root, f))) : undefined;
  if (mwFile) serverModules.add(mwFile);
  for (const f of staticApiModules) serverModules.delete(f);

  const genDir = join(root, ".optz/gen/vercel");
  mkdirSync(genDir, { recursive: true });
  const entryTs = join(genDir, "entry.ts");
  writeFileSync(entryTs, functionEntry({ root, manifest, serverModules, staticApiModules, mwFile, catchAll, gated }));
  const result = await Bun.build({
    entrypoints: [entryTs],
    outdir: funcDir,
    naming: "index.mjs",
    target: "node",
    format: "esm",
    minify: true,
    external: ["sharp", "satori", "@resvg/resvg-js"],
    define: { "process.env.NODE_ENV": codeLiteral("production") },
  });
  if (!result.success) throw new AggregateError(result.logs, "optz: Vercel function bundle failed");
  writeFileSync(join(funcDir, ".vc-config.json"), JSON.stringify({ runtime: opts.runtime ?? "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", supportsResponseStreaming: true }, null, 2) + "\n");
  writeFileSync(join(outDir, "config.json"), JSON.stringify({ version: 3, routes, overrides }, null, 2) + "\n");
  return { outDir, pages: pagePaths.size, prerenderedApis: apiPaths.length, functionModules: serverModules.size, catchAll, gated };
}

function functionEntry(o: { root: string; manifest: Manifest; serverModules: Set<string>; staticApiModules: Set<string>; mwFile?: string; catchAll: boolean; gated: string[] }): string {
  const src = import.meta.dir;
  const configFile = ["optz.config.ts", "optz.config.js"].find((f) => existsSync(join(o.root, f)));
  const loaders = [
    ...[...o.serverModules].map((file) => `  ${codeLiteral(file)}: () => import(${codeLiteral(join(o.root, file))}),`),
    // The CDN serves the built GET/HEAD representations; the function only reports the
    // allowed methods (or 404 for a path with no built representation).
    ...[...o.staticApiModules].map((file) => `  ${codeLiteral(file)}: async () => ({ GET: () => new Response(null, { status: 404 }) }),`),
  ].join("\n");
  return `import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { BodyLimitError, BodyTimeoutError, readBody } from ${codeLiteral(join(src, "body.ts"))};
import { createApp, middlewareFrom } from ${codeLiteral(join(src, "handler.ts"))};
import { cacheFor, fnv, typeOf, type StaticEntry } from ${codeLiteral(join(src, "static.ts"))};
import { resolveConfig } from ${codeLiteral(join(src, "types.ts"))};
${configFile ? `import userConfig from ${codeLiteral(join(o.root, configFile))};` : "const userConfig = {};"}

process.env.NODE_ENV ??= "production";

const manifest = ${codeLiteral(o.manifest)};
const config = resolveConfig(userConfig as never);
const modules: Record<string, () => Promise<unknown>> = {
${loaders}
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
      map.set(url, { body, type: typeOf(url), etag: '"' + fnv(body) + '"', cache: cacheFor(url) });
    }
  };
  if (existsSync(dir)) walk(dir);
  return map;
}

const mwFile = ${codeLiteral(o.mwFile ?? "")};
const catchAll = ${o.catchAll};
const gated = new Set<string>(${codeLiteral(o.gated)});
let appPromise: ReturnType<typeof createApp> | undefined;
const files = new Map<string, StaticEntry>();
const mcpPath = config.mcp?.path ?? "/mcp";
let pagesLoaded = false;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const middleware = config.features.middleware && mwFile ? middlewareFrom((await load(mwFile)) as Parameters<typeof middlewareFrom>[0]) : [];
      return createApp({ manifest: manifest as never, config, files, middleware, platform: { load, hash: fnv } });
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

    // API-only invocations avoid opening, reading or hashing the page corpus.
    if (!pagesLoaded && (catchAll || gated.has(url.pathname) || url.pathname === mcpPath)) {
      for (const [file, entry] of loadHtmlFiles()) files.set(file, entry);
      pagesLoaded = true;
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
}
