// The request handler: pages, data, API routes, Server Actions, middleware, the response cache,
// incremental static regeneration, draft mode, i18n, parallel and intercepting routes.
// Web-standard code only (plus node:async_hooks): the Bun server, the compiled binary and the
// edge worker all run this same function.
//
// Speed comes from doing almost nothing per request for the common cases: pre-rendered pages,
// their data and every asset are in memory with brotli and gzip copies and an ETag, so serving
// them is a map lookup. React's server renderer isn't even loaded until a dynamic page needs it.
import { createRouteMatcher } from "./route-index";
import { readBody } from "./body";
import { selectEncoding } from "./encoding";
import { BOUND_FIELD, tagModule } from "./actions-runtime";
import { cacheControl, privateResponse, ResponseCache } from "./cache";
import { changeTags, MAX_STORE_TTL_MS, pathTags, userTag } from "./cache-store";
import { als, clearDataCaches, inStore, inStoreSync, newStore, trackRequest, type AppServices, type RequestStore } from "./context";
import { apiStaticPath, htmlPath, type Manifest, type ManifestRoute, type ManifestSlot } from "./manifest";
import { compilePattern, dataPath, fillDestination, inScope, matchRoute, matchSegments, safeDecode } from "./match";
import { fnv, prerenderHeaders, send, sendFast, type StaticEntry } from "./static";
import { SAFE_NOOP, STATIC_HEADERS } from "./security";
import type { LocaleInfo } from "./runtime";
import type { RenderInput, Rendered, SlotInput } from "./render";
import { PageModules, type PagePublication } from "./page-publication";
import { DRAFT_COOKIE } from "./server-api";
import type { ApiContext, ApiModule, ErrorModule, LayoutModule, Locals, Middleware, MiddlewareContext, PageModule, ResolvedConfig, RevalidationChange, RouteCache } from "./types";

export interface Platform {
  /** Loads a project module by its path relative to the project root ("app/routes/x.tsx"). */
  load(file: string): Promise<unknown>;
  hash?(data: Uint8Array | string): string;
  gzip?(data: Uint8Array): Uint8Array;
  brotli?(data: Uint8Array): Uint8Array;
  /** Dev only: the error overlay page for a render error (the Bun dev server provides it). */
  devErrorPage?(error: unknown, build: number): Promise<Response>;
  /** The image optimizer behind /_optz/image (needs a native image library). */
  images?(req: Request, url: URL, files: Map<string, StaticEntry>): Promise<Response>;
  /** Renders an Open Graph image component to PNG. */
  og?(mod: unknown, props: Record<string, unknown>): Promise<Uint8Array>;
  /** Compresses a streamed response, flushing after every chunk so streaming still works. */
  compressStream?(body: ReadableStream<Uint8Array>, encoding: "br" | "gzip"): ReadableStream<Uint8Array>;
}

export interface AppOptions {
  manifest: Manifest;
  config: ResolvedConfig;
  files: Map<string, StaticEntry>;
  platform: Platform;
  middleware?: Middleware[];
  dev?: boolean;
  /** `optz build`: render static pages and shells instead of serving them from `files`. */
  prerender?: boolean;
  /** Where after(), waitUntil() and ISR work go when the request's platform doesn't pass its
   *  own waitUntil (the Bun server tracks them so a shutdown can wait). */
  waitUntil?: (p: Promise<unknown>) => void;
}

/** What the platform passes per request: edge workers' bindings and waitUntil(). */
export interface RequestPlatform {
  env?: Record<string, unknown>;
  waitUntil?: (p: Promise<unknown>) => void;
}

type NativeStaticHandler = (req: Request) => Response | Promise<Response>;

export interface App {
  fetch(req: Request, platform?: RequestPlatform): Promise<Response>;
  fetchSync(req: Request, platform?: RequestPlatform): Response | Promise<Response>;
  nativeRoutes?: Record<string, { GET: NativeStaticHandler; HEAD: NativeStaticHandler }>;
  applyRevalidation(change: RevalidationChange): void;
  setRevalidationListener(fn: (change: RevalidationChange) => void): void;
  cache: ResponseCache | null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function hasKeys(obj: object): boolean {
  return Object.keys(obj).length > 0;
}

function pathEnd(url: string, start: number): number {
  const query = url.indexOf("?", start);
  const fragment = url.indexOf("#", start);
  if (query === -1) return fragment === -1 ? url.length : fragment;
  return fragment === -1 ? query : Math.min(query, fragment);
}

/** A middleware module's functions, limited to its `matcher` paths when it exports one:
 *  export const matcher = ["/admin/[...rest]", "/api/[...rest]"]   (route syntax). */
const scopedMiddleware = new WeakMap<Middleware, { run: Middleware; matches: (path: string) => boolean }>();

export function middlewareFrom(mod: { default?: Middleware | Middleware[]; matcher?: string | string[] }): Middleware[] {
  const list = mod.default ? (Array.isArray(mod.default) ? mod.default : [mod.default]) : [];
  if (!mod.matcher) return list;
  const matcherRoutes = (Array.isArray(mod.matcher) ? mod.matcher : [mod.matcher]).map((p) => ({ segments: compilePattern(p) }));
  const matcher = createRouteMatcher(matcherRoutes);
  const matches = (p: string) => matcher(p) !== null;
  return list.map((mw): Middleware => {
    const wrapped: Middleware = (ctx, next) => matches(ctx.url.pathname) ? mw(ctx, next) : next();
    scopedMiddleware.set(wrapped, { run: mw, matches });
    return wrapped;
  });
}

/** Hop-by-hop headers (RFC 9110) and forwarding headers a client could forge: never passed on. */
const HOP = /^(connection|keep-alive|proxy-authenticate|proxy-authorization|proxy-connection|te|trailer|transfer-encoding|upgrade|host|forwarded|x-forwarded-.*|x-real-ip)$/i;

const JSON_HEADERS = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-cache" });
const jsonRes = (v: unknown, status = 200, extra?: Record<string, string>) =>
  extra
    ? new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...extra } })
    : new Response(JSON.stringify(v), { status, headers: JSON_HEADERS });

/** Streamed responses carry their CSP nonce in this header until middleware is done; then it
 *  is added to the Content-Security-Policy and removed. */
const NONCE = "x-optz-nonce";

type ApiHandler = (ctx: ApiContext) => Response | Promise<Response>;

function apiError(error: unknown): Response {
  // A thrown Response (redirect(), readJson()'s 400/415, or your own) is the answer.
  if (error instanceof Response) return error;
  if (error instanceof Error && error.name === "NotFound") return jsonRes({ error: error.message || "Not found" }, 404);
  throw error;
}

function apiCacheControl(res: Response, rc: RouteCache): Response {
  if (res.status !== 200 || res.headers.has("cache-control")) return res;
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", cacheControl(rc));
  return out;
}

function callApi(handler: ApiHandler, ctx: ApiContext, rc?: RouteCache): Response | Promise<Response> {
  try {
    const out = handler(ctx);
    if (out instanceof Response) return rc ? apiCacheControl(out, rc) : out;
    return rc ? out.then((res) => apiCacheControl(res, rc), apiError) : out.catch(apiError);
  } catch (error) {
    return apiError(error);
  }
}
/** Requests whose response streamed (so only they pay for the nonce header lookup). */
const streamed = new WeakSet<object>();

function withNonce(res: Response, nonce: string): Response {
  const csp = res.headers.get("content-security-policy");
  if (!csp) return res;
  const add = `'nonce-${nonce}'`;
  const directives = csp.split(";").map((d) => d.trim());
  const i = directives.findIndex((d) => d.startsWith("script-src "));
  if (i >= 0) directives[i] += ` ${add}`;
  else {
    const def = directives.find((d) => d.startsWith("default-src "));
    directives.push(`script-src ${def ? def.slice("default-src ".length) : "'self'"} ${add}`);
  }
  res.headers.set("Content-Security-Policy", directives.join("; "));
  return res;
}

/** Best locale for an Accept-Language header. */
export function pickLocale(header: string | null, locales: string[]): string | undefined {
  const wanted = (header ?? "")
    .split(",")
    .map((p) => {
      const [tag, q] = p.trim().split(";q=");
      return { tag: tag.toLowerCase(), q: q ? Number(q) : 1 };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q);
  for (const { tag } of wanted) {
    const exact = locales.find((l) => l.toLowerCase() === tag);
    if (exact) return exact;
    const base = locales.find((l) => l.toLowerCase().split("-")[0] === tag.split("-")[0]);
    if (base) return base;
  }
  return undefined;
}

/**
 * Create the shared Bun/edge request handler from registered routes and platform services.
 * Built pages are served from memory; routes needing rendering load their modules on demand.
 */
export async function createApp({ manifest, config, files, platform, middleware = [], dev, prerender, waitUntil: defaultWaitUntil }: AppOptions): Promise<App> {
  const F = config.features;
  const matchPage = createRouteMatcher(manifest.routes);
  // <Image> rendered on the server offers the widths the optimizer produces.
  const services: AppServices = {};
  let anyStreamed = false;
  const appStore = (init: Parameters<typeof newStore>[0]): RequestStore => ({
    services,
    request: init.request,
    url: init.url,
    locals: init.locals,
    locale: init.locale,
    draft: init.draft,
    revalidated: false,
    env: init.env,
    waitUntil: init.waitUntil ?? defaultWaitUntil,
  });
  /** Serve built files (production) rather than rendering (dev, build). */
  const live = !dev && !prerender;
  const hash = platform.hash ?? fnv;
  // The second cache level (config.cache.store): production only. Keys for responses carry the
  // build, so a deploy never serves what older code rendered; ISR entries record it instead.
  const store = live ? config.cache.store : undefined;
  const storeError = (e: unknown) => console.error("optz: cache store:", e);
  const responseTags = (key: string, rc: RouteCache) => [...pathTags(key.split("\n")[0].split("?")[0]), ...(rc.tags ?? []).map(userTag)];
  const cache = F.cache && !prerender
    ? new ResponseCache(config.cache.maxEntries, config.cache.maxBytes, { hash, gzip: platform.gzip, brotli: platform.brotli },
      store ? { store, namespace: `rc:${manifest.builtAt}:`, tags: responseTags, onError: storeError } : undefined)
    : null;
  const modules = new PageModules((file) => platform.load(file), prerender);
  // Loaded on first use: a fully static site never pays for React's server renderer.
  let renderMod: Promise<typeof import("./render")> | undefined;
  let renderResolved: typeof import("./render") | undefined;
  const render = () => (renderMod ??= import("./render").then((m) => (renderResolved = m)));
  const proxies = Object.entries(config.proxy ?? {})
    .sort((a, b) => b[0].length - a[0].length)
    .map(([prefix, rule]) => ({ prefix, rule, target: new URL(rule.target) }));
  const proxyFor = (p: string) => {
    for (let i = 0; i < proxies.length; i++) {
      const x = proxies[i];
      if (p === x.prefix || p.startsWith(x.prefix + "/")) return x;
    }
    return undefined;
  };
  // Config redirects, rewrites and headers, compiled once.
  const compiled = <T extends { source: string }>(list: T[] = []) => list.map((r) => ({ ...r, segments: compilePattern(r.source) }));
  const redirectRules = compiled(config.redirects);
  const rewriteRules = compiled(config.rewrites);
  const headerRules = (config.headers ?? []).map((r) => ({
    ...r,
    segments: compilePattern(r.source),
    entries: Object.entries(r.headers),
  }));
  const firstMatch = <R extends { segments: ReturnType<typeof compilePattern> }>(rules: R[], path: string) => {
    for (let i = 0; i < rules.length; i++) {
      const r = rules[i];
      const params = matchSegments(r.segments, path);
      if (params) return { rule: r, params };
    }
    return null;
  };

  /** Forwards a request to a proxy target: the target's path is kept, hop-by-hop and
   *  client-sent forwarding headers are dropped (and set from what this server knows), bodies
   *  are capped, and a target that doesn't answer in time is a 504. */
  async function proxy(req: Request, url: URL, x: (typeof proxies)[number]): Promise<Response> {
    const { prefix, rule, target } = x;
    const rest = rule.strip ? url.pathname.slice(prefix.length) || "/" : url.pathname;
    const dest = new URL(target);
    // A path beginning with // must never become a new URL authority.
    dest.pathname = target.pathname.replace(/\/+$/, "") + rest;
    dest.search = url.search;
    const limit = rule.maxBodySize ?? config.server.maxRequestBodySize;
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > limit) return jsonRes({ error: "request body too large" }, 413);
    const headers = new Headers();
    req.headers.forEach((v, k) => {
      if (!HOP.test(k)) headers.set(k, v);
    });
    const trusted = config.server.trustProxy;
    const xff = trusted ? req.headers.get("x-forwarded-for") : null;
    if (xff) headers.set("X-Forwarded-For", xff);
    headers.set("X-Forwarded-Host", (trusted && req.headers.get("x-forwarded-host")) || url.host);
    headers.set("X-Forwarded-Proto", (trusted && req.headers.get("x-forwarded-proto")) || url.protocol.slice(0, -1));
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.body;
    let body: BodyInit | undefined;
    if (hasBody) {
      try { body = await readBody(req.body, limit, rule.timeoutMs ?? 30_000) as BodyInit; }
      catch { return jsonRes({ error: "request body too large or timed out" }, 413); }
    }
    try {
      const res = await globalThis.fetch(dest, { method: req.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(rule.timeoutMs ?? 30_000) });
      // A copy with mutable headers, so middleware can still add its own.
      const out = new Headers();
      res.headers.forEach((v, k) => {
        if (!/^(connection|keep-alive|transfer-encoding|content-encoding|content-length)$/i.test(k)) out.append(k, v);
      });
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    } catch (e) {
      const timedOut = (e as Error)?.name === "TimeoutError";
      return jsonRes({ error: timedOut ? `upstream ${target.origin} didn't answer in time` : `upstream ${target.origin} is not reachable` }, timedOut ? 504 : 502);
    }
  }
  const defaultAssets = { entry: manifest.entry, css: manifest.css, preload: [] as string[], islands: manifest.islands, fonts: manifest.fonts, dev, build: manifest.builtAt };
  const routeAssets = new Map<ManifestRoute, typeof defaultAssets>();
  const assets = (r?: ManifestRoute) => {
    if (!r) return defaultAssets;
    let a = routeAssets.get(r);
    if (!a) {
      a = { entry: manifest.entry, css: manifest.css, preload: r.preload ?? [], islands: manifest.islands, fonts: manifest.fonts, dev, build: manifest.builtAt };
      routeAssets.set(r, a);
    }
    return a;
  };
  const i18n = config.i18n;

  // Server Actions are tagged up front so pages that render <form action={fn}> get real URLs.
  if (F.actions) for (const [id, a] of Object.entries(manifest.actions ?? {})) await tagModule((await modules.load<Record<string, unknown>>(a.file)) as Record<string, unknown>, id, a);

  // HTML pages: speculation rules (prerender on hover in Chromium) and the CDN cache policy.
  const SPECULATION = '"/_optz/speculation.json"';
  const htmlCache = config.server.cdnMaxAge ? `public, max-age=0, s-maxage=${config.server.cdnMaxAge}, stale-while-revalidate=86400` : "no-cache";
  const pageHeaders: Record<string, string> = config.client.speculation && config.client.mode === "islands" && live && files.has("/_optz/speculation.json") ? { "Speculation-Rules": SPECULATION } : {};
  // With a CDN caching pages, each carries tags to purge it by: its path and the page's tags.
  const cdnTagged = !!config.server.cdnMaxAge;
  const pageHeadersFor = (path: string): Record<string, string> => {
    if (!cdnTagged) return pageHeaders;
    const route = matchPage(splitLocale(path).inner)?.route;
    const tags = [`optz-path:${path}`, ...(route?.tags ?? [])];
    return { ...pageHeaders, "Cache-Tag": tags.join(","), "Surrogate-Key": tags.join(" ") };
  };
  for (const [url, e] of files) {
    if (!e.type.startsWith("text/html")) continue;
    const internal = url.startsWith("/_optz/") || /(^|\/)404\.html$/.test(url);
    e.headers = { ...e.headers, ...(internal ? pageHeaders : pageHeadersFor(url === "/index.html" ? "/" : url.replace(/\/index\.html$/, ""))) };
    if (!url.startsWith("/_optz/")) e.cache = htmlCache;
  }

  // Restore the API's application headers; transport metadata is generated from its built body.
  for (const s of Object.values(manifest.apiStatic ?? {})) {
    const f = files.get(s.file);
    if (f) files.set(s.file, { ...f, type: s.type, cache: s.headers?.["cache-control"] ?? "no-cache", headers: s.headers });
  }

  // Pre-classify middleware once: unscoped STATIC_HEADERS (e.g. secureHeaders()) fold directly
  // into static response headers; SAFE_NOOP (e.g. csrf()) skips work on GET/HEAD.
  const mwEntries = middleware.map((mw) => {
    const s = scopedMiddleware.get(mw);
    const fn = s ? s.run : mw;
    const staticHeaders = !s ? (fn as Middleware & { [STATIC_HEADERS]?: Record<string, string> })[STATIC_HEADERS] : undefined;
    const safeNoop = !!(fn as Middleware & { [SAFE_NOOP]?: boolean })[SAFE_NOOP];
    return { mw: fn, matches: s ? s.matches : null as ((path: string) => boolean) | null, staticHeaders, safeNoop };
  });
  const foldedHeaders: Record<string, string> = {};
  for (let i = mwEntries.length - 1; i >= 0; i--) {
    const sh = mwEntries[i].staticHeaders;
    if (sh) for (const [name, value] of Object.entries(sh)) foldedHeaders[name.toLowerCase()] = value;
  }
  const foldedHeaderEntries = Object.entries(foldedHeaders);
  const hasFoldedHeaders = foldedHeaderEntries.length > 0;
  const dynamicGetMwEntries = mwEntries.filter((entry) => !entry.staticHeaders && !entry.safeNoop);
  const foldedEntryCache = hasFoldedHeaders ? new WeakMap<StaticEntry, StaticEntry>() : null;
  const withFolded = (entry: StaticEntry): StaticEntry => {
    if (!hasFoldedHeaders) return entry;
    let cached = foldedEntryCache!.get(entry);
    if (!cached) {
      cached = { ...entry, headers: entry.headers ? { ...entry.headers, ...foldedHeaders } : foldedHeaders };
      foldedEntryCache!.set(entry, cached);
    }
    return cached;
  };
  const setFoldedHeaders = (response: Response): Response => {
    for (const [name, value] of foldedHeaderEntries) response.headers.set(name, value);
    return response;
  };

  type StaticFastEntry = { entry: StaticEntry; foldedEntry: StaticEntry; route: ManifestRoute };
  // Direct O(1) lookup table for pre-rendered static pages and prerendered APIs in production.
  const staticFast = new Map<string, StaticFastEntry>();
  if (live) {
    for (const [fileUrl, entry] of files) {
      if (fileUrl === "/index.html" || fileUrl.endsWith("/index.html")) {
        const pub = fileUrl === "/index.html" ? "/" : fileUrl.slice(0, -11);
        const m = matchPage(i18n ? splitLocale(pub).inner : pub);
        if (m && m.route.kind === "page" && m.route.render === "static") {
          staticFast.set(pub, { entry, foldedEntry: withFolded(entry), route: m.route });
        }
      }
    }
    if (F.api) {
      for (const [pub, s] of Object.entries(manifest.apiStatic ?? {})) {
        const f = files.get(s.file);
        const m = matchPage(pub);
        if (f && m && m.route.kind === "api" && m.route.prerendered) {
          staticFast.set(pub, { entry: f, foldedEntry: withFolded(f), route: m.route });
        }
      }
    }
  }

  let revalidationListener: ((change: RevalidationChange) => void) | undefined;

  // ---- MCP: app/mcp tools, prompts and resources for AI clients (loaded on first request) ----
  const mcpPath = config.mcp?.path ?? "/mcp";
  const mcpOn = F.mcp && !prerender && (!!manifest.mcp?.length || !!config.mcp);
  let mcpServer: Promise<ReturnType<typeof import("./mcp").createMcpServer>> | undefined;
  const mcp = () =>
    (mcpServer ??= import("./mcp").then(async ({ createMcpServer, sitePages }) =>
      createMcpServer({
        config,
        dev,
        modules: await Promise.all((manifest.mcp ?? []).map(async (file) => ({ file, mod: await modules.load(file) }))),
        pages: () => sitePages([...files].map(([u, e]): [string, Uint8Array] => [u, e.body]), (config.llms || undefined)?.exclude),
        // With middleware, a page is only readable over MCP if a GET for it, with the caller's
        // cookies and credentials, gets through: what the middleware protects stays protected.
        canRead: middleware.length
          ? async (path, c) => {
              const headers = new Headers();
              for (const h of ["cookie", "authorization"]) {
                const v = c.request.headers.get(h);
                if (v) headers.set(h, v);
              }
              const req = new Request(new URL(path, c.url), { headers });
              const url = new URL(req.url);
              const ctx = { request: req, url, locals: {} as Locals };
              const res = await inStore(appStore({ ...ctx, draft: false }), (s) => run(ctx, s));
              await res.body?.cancel();
              return res.status === 200;
            }
          : undefined,
      }),
    ));

  // ---- draft mode: a cookie signed with the secret ----
  // The cookie is "<expiry>.<nonce>.<HMAC of both>": it expires (Max-Age and the signed expiry),
  // and each one is different, so a copied cookie stops working when it expires.
  const env = typeof process !== "undefined" ? process.env : ({} as Record<string, string | undefined>);
  const configured = config.draft?.secret || env.OPTZ_DRAFT_SECRET || undefined;
  const secret = configured ?? crypto.randomUUID();
  const draftMaxAge = config.draft?.maxAge ?? 86400;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64 = (s: string) => {
    try {
      return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    } catch {
      return null;
    }
  };
  // With a random secret, only cookies set by this process can be valid: skip the check (a
  // header lookup on every static request) until draft mode is first turned on.
  let draftPossible = !!configured;
  let warned = false;
  services.draftToken = async () => {
    draftPossible = true;
    if (!configured && !dev && !warned) {
      warned = true;
      console.warn("optz: draft mode without draft.secret or OPTZ_DRAFT_SECRET: cookies only work on this server process");
    }
    // Sign when enabled, so an idle server never issues an already-expired pooled token.
    // inStore() awaits the cookie without changing draftMode().enable()'s synchronous API.
    const payload = `${Math.floor(Date.now() / 1000) + draftMaxAge}.${b64(crypto.getRandomValues(new Uint8Array(12)))}`;
    const value = `${payload}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload))))}`;
    return { value, maxAge: draftMaxAge };
  };
  const isDraft = async (req: Request): Promise<boolean> => {
    if (!draftPossible) return false;
    const header = req.headers.get("cookie");
    if (!header || !header.includes(DRAFT_COOKIE)) return false;
    const { parseCookies } = await import("./server-api");
    const v = parseCookies(header).get(DRAFT_COOKIE);
    const parts = v?.split(".");
    if (!parts || parts.length !== 3) return false;
    const exp = Number(parts[0]);
    if (!Number.isSafeInteger(exp) || exp < Date.now() / 1000) return false;
    const sig = unb64(parts[2]);
    return !!sig && crypto.subtle.verify("HMAC", key, sig as BufferSource, encoder.encode(`${parts[0]}.${parts[1]}`));
  };

  // ---- incremental static regeneration -------------------------------------------------------
  // Static files are fresh as of manifest.builtAt (or their last regeneration). They go stale
  // after `revalidate` seconds, or when revalidatePath/revalidateTag names them; the next
  // request gets the stale copy while one background render replaces it.
  const renderedAt = new Map<string, { time: number; revision: number }>();
  // When an invalidation is evicted, older snapshots still count as stale.
  const pathStamps = new Map<string, number>();
  const prefixStamps = new Map<string, number>();
  const tagStamps = new Map<string, number>();
  const MAX_STAMPS = 5000;
  let floor = 0;
  let revision = 0;
  const stamp = (m: Map<string, number>, k: string) => {
    m.delete(k);
    m.set(k, revision);
    while (m.size > MAX_STAMPS) {
      const [oldest, at] = m.entries().next().value as [string, number];
      m.delete(oldest);
      floor = Math.max(floor, at);
    }
  };
  const regenerating = new Set<string>();

  /** Applies a change in this process: ISR stamps and the response cache. */
  function applyChange(change: RevalidationChange) {
    if (!change.paths.length && !change.tags.length) return;
    revision++;
    for (const { path: p, prefix } of change.paths) {
      if (prefix) stamp(prefixStamps, p === "/" ? "/" : p + "/");
      stamp(pathStamps, p);
      cache?.invalidate((k) => {
        const kp = k.split("\n")[0].split("?")[0];
        return prefix ? kp === p || kp.startsWith(p === "/" ? "/" : p + "/") : kp === p;
      });
    }
    for (const tag of change.tags) {
      stamp(tagStamps, tag);
      cache?.invalidate((_k, rc) => !!rc.tags?.includes(tag));
    }
    clearDataCaches(change.tags, services);
    // Every process that hears of a change drops it from the store too: deleting twice is cheap,
    // and it also clears a render that another instance stored just before it heard.
    if (store) void store.deleteTags(changeTags(change)).catch(storeError);
  }

  // ---- revalidation beyond this process: peers and the CDN ----
  const rv = config.revalidation;
  const rvSecret = rv?.secret || (typeof process !== "undefined" ? process.env.OPTZ_REVALIDATE_SECRET : undefined) || "";
  const rvKey = rvSecret ? await crypto.subtle.importKey("raw", encoder.encode(rvSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]) : null;
  const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (rv?.peers?.length && !rvKey) console.warn("optz: revalidation.peers needs revalidation.secret (or OPTZ_REVALIDATE_SECRET); changes stay on this instance");

  /** A change made here: applied, sent to the peers and the CDN. */
  function publish(change: RevalidationChange) {
    applyChange(change);
    revalidationListener?.(change);
    if (rvKey && rv?.peers?.length) {
      const body = JSON.stringify({ at: Date.now(), change });
      void crypto.subtle.sign("HMAC", rvKey, encoder.encode(body)).then((sig) => {
        for (const peer of rv.peers!) {
          globalThis
            .fetch(new URL("/_optz/revalidate", peer), { method: "POST", headers: { "Content-Type": "application/json", "X-Optz-Signature": hex(sig) }, body, signal: AbortSignal.timeout(5000) })
            .then((r) => r.ok || console.error(`optz: revalidating ${peer} answered ${r.status}`))
            .catch((e: Error) => console.error(`optz: revalidating ${peer} failed: ${e.message}`));
        }
      });
    }
    if (rv?.purge) {
      try {
        void Promise.resolve((rv.purge as (c: RevalidationChange, origin?: string) => unknown)(change, siteOrigin)).catch((e: Error) => console.error("optz: revalidation.purge:", e));
      } catch (e) {
        console.error("optz: revalidation.purge:", e);
      }
    }
  }

  /** POST /_optz/revalidate from a peer: a signed change, applied here and in this host's sibling
   *  workers (through the supervisor), but not sent on to the peers again. */
  async function receiveRevalidation(req: Request): Promise<Response> {
    if (req.method !== "POST" || !rvKey) return jsonRes({ error: "not found" }, 404);
    const sig = req.headers.get("x-optz-signature") ?? "";
    const bytes = sig.match(/^[0-9a-f]{64}$/) ? Uint8Array.from(sig.match(/../g)!, (h) => parseInt(h, 16)) : null;
    if (!bytes) return jsonRes({ error: "bad signature" }, 403);
    let body: Uint8Array;
    try { body = await readBody(req.body, config.server.maxRequestBodySize); }
    catch { return jsonRes({ error: "request body too large or timed out" }, 413); }
    if (!(await crypto.subtle.verify("HMAC", rvKey, bytes, body as BufferSource))) return jsonRes({ error: "bad signature" }, 403);
    let msg: { at?: number; change?: RevalidationChange };
    try {
      msg = JSON.parse(decoder.decode(body));
    } catch {
      return jsonRes({ error: "bad body" }, 400);
    }
    // Replays of an old message are refused.
    if (typeof msg.at !== "number" || Math.abs(Date.now() - msg.at) > 60_000 || !msg.change) return jsonRes({ error: "stale or malformed" }, 400);
    const paths = (msg.change.paths ?? []).filter((p) => typeof p?.path === "string" && p.path.startsWith("/"));
    const tags = (msg.change.tags ?? []).filter((t) => typeof t === "string");
    const change: RevalidationChange = { paths: paths.map((p) => ({ path: p.path, prefix: !!p.prefix })), tags };
    applyChange(change);
    revalidationListener?.(change);
    return jsonRes({ ok: true });
  }

  services.revalidator = {
    path(path, type) {
      publish({ paths: [{ path: path.length > 1 ? path.replace(/\/+$/, "") : path, prefix: type === "layout" }], tags: [] });
    },
    tag(tag) {
      publish({ paths: [], tags: [tag] });
    },
  };

  function isStale(path: string, r: ManifestRoute): boolean {
    // Not yet compared with the store in this process: the synchronous paths hand it to one that
    // can wait for restore().
    if (store && !restored.has(path)) return true;
    if (r.revalidate === undefined && revision === 0) return false;
    const rendered = renderedAt.get(path);
    if (r.revalidate !== undefined && Date.now() - (rendered?.time ?? manifest.builtAt) > r.revalidate * 1000) return true;
    return changedSince(path, r, rendered?.revision ?? 0);
  }

  /** Whether a revalidatePath/revalidateTag since `lastRevision` covers this page. */
  function changedSince(path: string, r: ManifestRoute, lastRevision: number): boolean {
    if (floor > lastRevision || (pathStamps.get(path) ?? 0) > lastRevision) return true;
    for (const [prefix, at] of prefixStamps) if (at > lastRevision && path.startsWith(prefix)) return true;
    for (const tag of r.tags ?? []) if ((tagStamps.get(tag) ?? 0) > lastRevision) return true;
    return false;
  }

  // ---- ISR in the store ----------------------------------------------------------------------
  // A regenerated page (HTML and data together) or prerendered API response is written under
  // isr:<path>, marked with the build it belongs to. The first request for a built path in a new
  // process reads it back, so a restart serves the latest render instead of the build's.
  type IsrMeta = { builtAt: number; kind: "page"; split: number } | { builtAt: number; kind: "api"; type: string; headers: Record<string, string> };
  const restored = new Set<string>();
  const restoring = new Map<string, Promise<void>>();
  const isrKey = (path: string) => "isr:" + path;
  const isrTags = (path: string, r: ManifestRoute) => [...pathTags(path), ...(r.tags ?? []).map(userTag)];

  function installApi(publicPath: string, r: ManifestRoute, body: Uint8Array, type: string, headers: Record<string, string>) {
    const entry = { ...entryOf(body, type, headers["cache-control"] ?? "no-cache"), headers };
    files.set(apiStaticPath(publicPath), entry);
    if (live) staticFast.set(publicPath, { entry, foldedEntry: withFolded(entry), route: r });
  }

  function installPage(publicPath: string, r: ManifestRoute, html: Uint8Array, data: Uint8Array) {
    const page = { ...entryOf(html, "text/html; charset=utf-8", htmlCache), headers: pageHeadersFor(publicPath) };
    // Publish the two representations together, with no asynchronous work between them.
    files.set(htmlPath(publicPath), page);
    files.set(dataPath(publicPath), entryOf(data, "application/json", "no-cache"));
    if (live) staticFast.set(publicPath, { entry: page, foldedEntry: withFolded(page), route: r });
  }

  /** Once per path and process: the store's render, if it's newer than what's here. */
  function restore(path: string, r: ManifestRoute): Promise<void> | undefined {
    if (!store || restored.has(path)) return undefined;
    let running = restoring.get(path);
    if (!running) {
      running = (async () => {
        try {
          const stored = await store.get(isrKey(path));
          const meta = stored?.meta as IsrMeta | undefined;
          // A render from another build, or one this process made meanwhile, wins over it.
          if (!stored || meta?.builtAt !== manifest.builtAt || renderedAt.has(path)) return;
          if (meta.kind === "page" && r.kind === "page" && meta.split <= stored.body.length) {
            installPage(path, r, stored.body.slice(0, meta.split), stored.body.slice(meta.split));
          } else if (meta.kind === "api" && r.kind === "api") {
            installApi(path, r, stored.body, meta.type, meta.headers);
          } else return;
          // Revision 0: a change this process has already heard of still makes it stale.
          renderedAt.set(path, { time: stored.storedAt, revision: 0 });
        } catch (e) {
          storeError(e);
        } finally {
          restored.add(path);
          restoring.delete(path);
        }
      })();
      restoring.set(path, running);
    }
    return running;
  }

  /** After a regeneration: keep it, unless a change since it started already made it stale. */
  async function persist(path: string, r: ManifestRoute, started: { time: number; revision: number }, body: Uint8Array, meta: IsrMeta) {
    if (!store || changedSince(path, r, started.revision)) return;
    try {
      await store.set(isrKey(path), { body, storedAt: started.time, meta }, { ttlMs: MAX_STORE_TTL_MS, tags: isrTags(path, r) });
    } catch (e) {
      storeError(e);
    }
  }

  const entryOf = (body: Uint8Array, type: string, cacheHeader: string): StaticEntry => {
    const text = /text|json|javascript|xml|svg/.test(type) && body.length > 512;
    return { body, type, etag: `"${hash(body)}"`, cache: cacheHeader, gz: text ? platform.gzip?.(body) : undefined, br: text ? platform.brotli?.(body) : undefined };
  };

  /** A request with no cookies, credentials or other headers, for rendering what everyone gets
   *  (ISR, on-demand static pages): one visitor's request must never shape a shared page. */
  const anonymous = (url: URL, publicPath: string): MiddlewareContext => {
    const u = new URL(publicPath, url.origin);
    return { request: new Request(u), url: u, locals: {} as Locals };
  };

  /** Regenerate anonymously and publish complete HTML/data together, keeping the old snapshot on failure. */
  function regenerate(trigger: MiddlewareContext, s: RequestStore, r: ManifestRoute, publicPath: string, inner: string, params: Record<string, string>, locale?: string) {
    if (regenerating.has(publicPath)) return;
    regenerating.add(publicPath);
    const started = { time: Date.now(), revision };
    const ctx = anonymous(trigger.url, publicPath);
    // Its own request store, too: headers() and cookies() in the loader see the anonymous request.
    const task = als.run(appStore({ request: ctx.request, url: ctx.url, locals: ctx.locals, locale, draft: false, env: s.env, waitUntil: s.waitUntil }), () => (async () => {
      // A render in the store may already be fresh enough.
      if (store && !restored.has(publicPath)) {
        await restore(publicPath, r);
        if (!isStale(publicPath, r)) return;
      }
      if (r.kind === "api") {
        const mod = await modules.load<Record<string, unknown>>(r.file);
        const res = await (mod.GET as (c: ApiContext) => Promise<Response>)({ ...ctx, params });
        if (res.status !== 200) return;
        if (als.getStore()!.setCookies?.length) throw new Error("Prerendered API responses must not set cookies");
        const headers = prerenderHeaders(res.headers);
        const body = new Uint8Array(await res.arrayBuffer());
        const type = res.headers.get("content-type") ?? "application/json";
        installApi(publicPath, r, body, type, headers);
        renderedAt.set(publicPath, started);
        await persist(publicPath, r, started, body, { builtAt: manifest.builtAt, kind: "api", type, headers });
      } else {
        const { renderPage, headTags } = renderResolved ?? (await render());
        const input = await renderInput(r, ctx, publicPath, inner, params, locale);
        let published: { html: Uint8Array; data: Uint8Array } | undefined;
        await input.publication.publish(async () => {
          const out = await renderPage(input, assets(r), config);
          if (out.kind === "notFound") {
            files.delete(htmlPath(publicPath));
            files.delete(dataPath(publicPath));
            staticFast.delete(publicPath);
            if (store) await store.delete([isrKey(publicPath)]).catch(storeError);
          }
          if (out.kind !== "page" || out.status !== 200) return;
          const payload = JSON.stringify({ ...out.payload, headHtml: headTags(out.payload.head, config, publicPath, localeInfo(locale)), lang: locale ?? config.lang });
          published = { html: encoder.encode(out.html), data: encoder.encode(payload) };
          installPage(publicPath, r, published.html, published.data);
          renderedAt.set(publicPath, started);
        });
        if (published) {
          const body = new Uint8Array(published.html.length + published.data.length);
          body.set(published.html);
          body.set(published.data, published.html.length);
          await persist(publicPath, r, started, body, { builtAt: manifest.builtAt, kind: "page", split: published.html.length });
        }
      }
    })()
      .catch((e) => console.error(`optz: regenerating ${publicPath} failed (serving the previous version):`, e))
      .finally(() => regenerating.delete(publicPath)));
    s.waitUntil?.(task);
  }

  // ---- rendering -------------------------------------------------------------------------------
  const localeInfo = (locale?: string): LocaleInfo | undefined =>
    i18n && locale ? { locale, locales: i18n.locales, defaultLocale: i18n.defaultLocale, prefixDefault: i18n.prefixDefault } : undefined;
  const localized = (inner: string, l: string) => (i18n && (l !== i18n.defaultLocale || i18n.prefixDefault) ? `/${l}${inner === "/" ? "" : inner}` : inner);

  async function slotInputs(r: ManifestRoute, inner: string, override?: { slot: ManifestSlot; route: ManifestRoute; params: Record<string, string> }) {
    if (!manifest.slots?.length) return undefined;
    return Promise.all(
      r.layouts.map(async (layout) => {
        const slots = manifest.slots.filter((s) => s.layout === layout);
        if (!slots.length) return undefined;
        const out: Record<string, SlotInput | null> = {};
        for (const s of slots) {
          if (override?.slot === s) {
            out[s.name] = { page: await modules.load<PageModule>(override.route.file), params: override.params };
            continue;
          }
          const m = matchRoute(s.routes, inner);
          if (m) out[s.name] = { page: await modules.load<PageModule>(m.route.file), params: m.params };
          else out[s.name] = s.default ? { page: await modules.load<PageModule>(s.default), params: {} } : null;
        }
        return out;
      }),
    );
  }

  /**
   * Load render modules and optional image dimensions. An unavailable image producer
   * must not prevent the page from rendering; image requests still report its failure.
   */
  async function renderInput(
    r: ManifestRoute,
    ctx: MiddlewareContext,
    publicPath: string,
    inner: string,
    params: Record<string, string>,
    locale?: string,
    draft = false,
    slotOverride?: Parameters<typeof slotInputs>[2],
  ): Promise<RenderInput & { publication: PagePublication }> {
    const pubOrPromise = modules.publication(r.og, publicPath);
    let page = modules.getSync<PageModule>(r.file);
    let layouts: LayoutModule[] | undefined;
    if (r.layouts.length === 0) layouts = [];
    else {
      let allLoaded = true;
      const arr = new Array<LayoutModule>(r.layouts.length);
      for (let i = 0; i < r.layouts.length; i++) {
        const lm = modules.getSync<LayoutModule>(r.layouts[i]);
        if (!lm) { allLoaded = false; break; }
        arr[i] = lm;
      }
      if (allLoaded) layouts = arr;
    }
    let error = r.error ? modules.getSync<ErrorModule>(r.error) : undefined;
    let loading = r.loading ? modules.getSync<RenderInput["loading"]>(r.loading) : undefined;
    let publication: PagePublication;

    if (page && layouts && (!r.error || error) && (!r.loading || loading) && !(pubOrPromise instanceof Promise)) {
      publication = pubOrPromise;
    } else {
      const [p, l, err, ld, pub] = await Promise.all([
        page ?? modules.load<PageModule>(r.file),
        layouts ?? Promise.all(r.layouts.map((lf) => modules.load<LayoutModule>(lf))),
        r.error ? (error ?? modules.load<ErrorModule>(r.error)) : undefined,
        r.loading ? (loading ?? modules.load<RenderInput["loading"]>(r.loading)) : undefined,
        pubOrPromise,
      ]);
      page = p;
      layouts = l;
      error = err;
      loading = ld;
      publication = pub;
    }
    const input: RenderInput & { publication: PagePublication } = {
      page,
      layouts,
      error,
      loading,
      slots: manifest.slots?.length ? await slotInputs(r, inner, slotOverride) : undefined,
      pattern: r.pattern,
      segments: r.segments,
      render: r.render,
      pathname: publicPath,
      params,
      og: publication.og,
      ogSize: publication.ogSize,
      publication,
      metadataBase: config.site?.url,
      i18n: localeInfo(locale),
      ctx: { url: ctx.url, request: trackRequest(ctx.request, als.getStore()), locals: ctx.locals, locale, draft },
    };
    if (i18n) {
      const langs: Record<string, string> = {};
      for (const l of i18n.locales) langs[l] = localized(inner, l);
      const orig = input.page.head;
      input.page = { ...input.page, head: (d, c) => ({ alternates: { languages: langs }, ...orig?.(d as never, c) }) } as PageModule;
    }
    return input;
  }

  function html(body: string, req: Request, status = 200, extra?: Record<string, string>): Response {
    const h: Record<string, string> = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", Vary: "Accept-Encoding", ...pageHeaders, ...extra };
    // The size threshold only decides whether gzip is preferred; a client that refuses identity
    // still gets gzip for a small body rather than a 406.
    const accept = req.headers.get("accept-encoding");
    const canGzip = !!(F.dynamicCompression && platform.gzip);
    const encoding = selectEncoding(accept, false, canGzip && body.length > 1024) ?? (canGzip ? selectEncoding(accept, false, true) : null);
    if (!encoding) return new Response("No acceptable content encoding", { status: 406, headers: { Vary: "Accept-Encoding" } });
    if (F.etag && status === 200) {
      const etag = `"${hash(body)}"`;
      h.ETag = etag;
      if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: h });
    }
    if (encoding === "gzip" && platform.gzip) {
      h["Content-Encoding"] = "gzip";
      return new Response(platform.gzip(encoder.encode(body)) as BodyInit, { status, headers: h });
    }
    return new Response(body, { status, headers: h });
  }

  /** Streamed pages are compressed on the fly (br, else gzip) with a flush per chunk. A client
   *  that accepts neither still gets the stream as is: streaming never answers 406. */
  function compressStreamed(req: Request, res: Response): Response {
    if (!F.dynamicCompression || !platform.compressStream || !res.body || req.method === "HEAD" || res.headers.has("content-encoding")) return res;
    const encoding = selectEncoding(req.headers.get("accept-encoding"), true, true);
    const vary = res.headers.get("vary");
    if (!vary || !/(^|,)\s*accept-encoding\s*(,|$)/i.test(vary)) res.headers.set("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    if (encoding !== "br" && encoding !== "gzip") return res;
    const out = new Response(platform.compressStream(res.body, encoding), { status: res.status, statusText: res.statusText, headers: res.headers });
    out.headers.set("Content-Encoding", encoding);
    out.headers.delete("Content-Length");
    return out;
  }

  async function finish(out: Rendered, ctx: MiddlewareContext, extra?: Record<string, string>): Promise<Response> {
    if (out.kind === "redirect") return out.response;
    if (out.kind === "notFound") return notFound(ctx);
    if (out.kind === "stream") {
      anyStreamed = true;
      streamed.add(ctx);
      return new Response(out.stream, {
        status: out.status,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no", [NONCE]: out.nonce, ...extra },
      });
    }
    return html(out.html, ctx.request, out.status, extra);
  }


  const withCache = (ctx: MiddlewareContext, rc: RouteCache | undefined, produce: () => Promise<Response>) => {
    rc ??= config.cache.default;
    if (hasKeys(ctx.locals)) return produce().then(privateResponse);
    if (!cache || !rc || (ctx.request.method !== "GET" && ctx.request.method !== "HEAD")) return produce();

    const store = als.getStore();
    let vary: Set<string> | undefined;
    const privateInputs = () => {
      if (store?.setCookies?.length || store?.draft) return true;
      if (!store?.reads?.size) return false;
      vary ??= new Set(rc.vary?.map((name) => name.toLowerCase()));
      for (const name of store.reads) if (!vary.has(name)) return true;
      return false;
    };
    if (privateInputs()) return produce().then(privateResponse);
    return cache.handle(ctx.request, ResponseCache.key(ctx.request, ctx.url, rc), rc, async () => {
      const res = await produce();
      return privateInputs() || hasKeys(ctx.locals) ? privateResponse(res) : res;
    });
  };

  async function notFound(ctx: MiddlewareContext, locale?: string): Promise<Response> {
    const f = (locale && files.get(`/${locale}/404.html`)) || files.get("/404.html");
    if (f) return send(f, ctx.request, 404);
    if (manifest.notFound) {
      const { renderPage } = await render();
      const page = await modules.load<PageModule>(manifest.notFound);
      const layouts = await Promise.all(manifest.rootLayouts.map((l) => modules.load<LayoutModule>(l)));
      const r = await renderPage(
        { page, layouts, pattern: "/_404", pathname: ctx.url.pathname, params: {}, i18n: localeInfo(locale), ctx: { url: ctx.url, locals: ctx.locals, locale } },
        assets(),
        config,
      );
      if (r.kind === "page") return html(r.html, ctx.request, 404);
    }
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }

  /** Serve navigation data with the same locale, metadata and publication policy as HTML. */
  async function data(ctx: MiddlewareContext, s: RequestStore): Promise<Response> {
    const p = ctx.url.pathname;
    const draft = s.draft;
    const pathname = p.slice("/_optz/data".length, -".json".length);
    const target = pathname === "/index" ? "/" : pathname;
    const { locale, inner } = splitLocale(target);
    s.locale = locale;
    const m = matchPage(inner);
    if (live && !draft) {
      if (store && m && files.has(p)) await restore(target, m.route);
      const f = files.get(p);
      if (f) {
        if (m && isStale(target, m.route)) regenerate(ctx, s, m.route, target, inner, m.params, locale);
        return send(f, ctx.request);
      }
    }
    if (!m || m.route.kind !== "page" || (live && !draft && m.route.render !== "dynamic" && !m.route.dynamicParams)) return jsonRes({ error: "not found" }, 404);
    const route = m.route;
    const input = await renderInput(route, ctx, target, inner, m.params, locale, draft);
    const produce = async () => {
      const { loadData, headTags } = await render();
      const r = await loadData(input);
      const extra = draft ? { "Cache-Control": "private, no-store" } : undefined;
      if (r.kind === "redirect") return jsonRes({ redirect: r.response.headers.get("Location") }, 200, extra);
      if (r.kind === "notFound") return jsonRes({ error: "not found" }, 404, extra);
      // The SPA router swaps the same head tags a full page load would have.
      return jsonRes({ ...r.payload, headHtml: headTags(r.payload.head, config, target, localeInfo(locale)), lang: locale ?? config.lang }, 200, extra);
    };
    return input.publication.respond(produce, () => draft ? produce() : withCache(ctx, input.page.cache, produce));
  }

  function splitLocale(path: string): { locale?: string; inner: string; prefixed: boolean } {
    if (!i18n) return { inner: path, prefixed: false };
    const first = path.split("/")[1];
    if (first && i18n.locales.includes(first)) return { locale: first, inner: path.slice(first.length + 1) || "/", prefixed: true };
    return { locale: i18n.defaultLocale, inner: path, prefixed: false };
  }

  // ---- same-origin checks ------------------------------------------------------------------------
  // The site's public origin comes from config (site.url), never from what a client says: Host
  // and X-Forwarded-Host are request headers anyone can set (X-Forwarded-Host only counts with
  // server.trustProxy). Without site.url, the request's own origin is the best there is.
  const siteOrigin = (() => {
    try {
      return config.site?.url ? new URL(config.site.url).origin : undefined;
    } catch {
      return undefined;
    }
  })();
  const loopback = (host: string) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  function sameSite(req: Request, url: URL, value: string | null): boolean {
    if (!value) return false;
    let o: URL;
    try {
      o = new URL(value);
    } catch {
      return false;
    }
    if (siteOrigin && o.origin === siteOrigin) return true;
    const fwd = config.server.trustProxy ? req.headers.get("x-forwarded-host") : null;
    const proto = config.server.trustProxy ? req.headers.get("x-forwarded-proto") : null;
    if (fwd) return o.host === fwd && (!proto || o.protocol === proto + ":");
    // With site.url set, another host is only trusted on a loopback name (dev); without it, the
    // request's own host is all we know.
    if (siteOrigin && !loopback(url.host)) return false;
    return o.host === url.host;
  }

  // ---- Server Actions ---------------------------------------------------------------------------
  async function action(ctx: MiddlewareContext, s: RequestStore): Promise<Response> {
    const { request: req, url } = ctx;
    const [, , , id, rawName] = url.pathname.split("/");
    const name = safeDecode(rawName ?? "") ?? "";
    const def = manifest.actions?.[id];
    if (!F.actions || !def || !def.exports.includes(name)) return jsonRes({ ok: false, error: "No such action." }, 404);
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const mode = req.headers.get("x-optz-action");
    if (mode && mode !== "json" && mode !== "form") return jsonRes({ ok: false, error: "Bad action mode." }, 400);
    // CSRF: calls from our client send a custom header (which needs CORS to send cross-site);
    // plain form posts must come from this site.
    if (!mode) {
      const origin = req.headers.get("origin");
      const fetchSite = req.headers.get("sec-fetch-site");
      const ok = origin && origin !== "null" ? sameSite(req, url, origin) : fetchSite === "same-origin";
      if (!ok) return new Response("Cross-site form posts aren't allowed.", { status: 403 });
    }
    // Where to go back to, worked out before the action runs: a bad Referer can't turn a
    // finished mutation into an error (and a retry into a second mutation).
    const ref = req.headers.get("referer");
    const back = (() => {
      if (!ref || !sameSite(req, url, ref)) return "/";
      const r = new URL(ref);
      return r.pathname + r.search;
    })();
    // The page the action was called from decides the locale.
    if (i18n) s.locale = splitLocale(ref && sameSite(req, url, ref) ? new URL(ref).pathname : "/").locale;
    let body: Uint8Array;
    try { body = await readBody(req.body, config.server.maxRequestBodySize); }
    catch { return jsonRes({ ok: false, error: "Action body exceeds its limit or timed out." }, 413); }
    const input = new Response(body as BodyInit, { headers: { "Content-Type": req.headers.get("content-type") ?? "" } });
    const fn = (await modules.load<Record<string, unknown>>(def.file))[name] as (...a: unknown[]) => unknown;
    let args: unknown[];
    if (mode === "json") {
      args = (await input.json().catch(() => null)) as unknown[];
      if (!Array.isArray(args)) return jsonRes({ ok: false, error: "Bad arguments." }, 400);
    } else {
      const fd = await input.formData().catch(() => null);
      if (!fd) return jsonRes({ ok: false, error: "Bad form data." }, 400);
      const lead: unknown[] = [];
      for (const field of ["$optz_args", BOUND_FIELD]) {
        const v = fd.get(field);
        if (typeof v === "string") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(v);
          } catch {
            parsed = undefined;
          }
          if (!Array.isArray(parsed)) return jsonRes({ ok: false, error: "Bad arguments." }, 400);
          lead.push(...parsed);
        }
        fd.delete(field);
      }
      // React's progressive-enhancement fields for bound/hidden data.
      for (const k of [...fd.keys()]) if (k.startsWith("$ACTION")) fd.delete(k);
      args = [...lead, fd];
    }
    try {
      const value = await fn(...args);
      if (!mode) return new Response(null, { status: 303, headers: { Location: back } });
      return jsonRes({ ok: true, value: value ?? null, revalidated: s.revalidated || undefined });
    } catch (e) {
      if (e instanceof Response && e.headers.get("location")) {
        const loc = e.headers.get("location")!;
        return mode ? jsonRes({ ok: true, redirect: loc, revalidated: s.revalidated || undefined }) : new Response(null, { status: 303, headers: { Location: loc } });
      }
      const { ActionError } = await import("./server-api");
      const msg = e instanceof ActionError || dev ? (e as Error).message : "Something went wrong.";
      if (!(e instanceof ActionError)) console.error(`optz: action ${def.file}#${name}:`, e);
      // An ActionError is an expected outcome ("write something first"): 422, with the message.
      if (e instanceof ActionError) return mode ? jsonRes({ ok: false, error: msg }, 422) : new Response(msg, { status: 422, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      return mode ? jsonRes({ ok: false, error: msg }, 500) : new Response(msg, { status: 500 });
    }
  }

  // ---- Open Graph images for pages rendered at request time ------------------------------------
  /** Serve built social images or render the registered producer with the page's current data. */
  async function og(ctx: MiddlewareContext): Promise<Response> {
    const f = files.get(ctx.url.pathname);
    if (f) return send(f, ctx.request);
    if (!platform.og) return notFound(ctx);
    const path = ctx.url.pathname.slice("/_optz/og".length, -".png".length);
    const target = path === "/index" ? "/" : path;
    const { locale, inner } = splitLocale(target);
    const m = matchPage( inner);
    if (!m?.route.og) return notFound(ctx);
    const route = m.route;
    return withCache(ctx, { maxAge: 3600, staleWhileRevalidate: 86400 }, async () => {
      const page = await modules.load<PageModule>(route.file);
      let data: unknown = null;
      if (page.loader) data = await page.loader({ url: ctx.url, request: trackRequest(ctx.request, als.getStore()), locals: ctx.locals, params: m.params, locale });
      const png = await platform.og!(await modules.load(route.og!), { params: m.params, data, locale });
      return new Response(png as BodyInit, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" } });
    });
  }

  const hasProxies = proxies.length > 0;
  const hasRedirects = redirectRules.length > 0;
  const hasRewrites = rewriteRules.length > 0;
  const hasHeaderRules = headerRules.length > 0;
  const hasStaticRedirects = hasKeys(manifest.redirects);
  const hasIntercepts = !!(manifest.intercepts?.length || manifest.slots?.some((x) => x.intercepts.length));
  const hasMiddleware = middleware.length > 0;
  const canCacheResponses = cache !== null;
  const canFastStaticTerminal =
    live &&
    !hasProxies &&
    !hasRedirects &&
    !hasStaticRedirects &&
    !hasIntercepts;
  const canFastMw =
    canFastStaticTerminal &&
    !hasRewrites &&
    !hasHeaderRules &&
    !i18n &&
    !F.requestLog;


  const hasDynamicGetMw = (path: string) => dynamicGetMwEntries.some((entry) => !entry.matches || entry.matches(path));

  const nativeMode = typeof Bun !== "undefined" && live ? config.server.nativeStatic : false;
  const nativeRoutes: App["nativeRoutes"] = nativeMode ? {} : undefined;
  if (nativeRoutes) {
    const register = (path: string, handler: NativeStaticHandler) => {
      // Bun patterns and decoded/normalized URL aliases must not change OPTZ route identity.
      if (!/^\/[a-zA-Z0-9._~/-]*$/.test(path) || path.includes("//")) return;
      const dispatch: NativeStaticHandler = (req) => {
        const url = req.url;
        const start = url.indexOf("/", url.indexOf("://") + 3);
        const end = pathEnd(url, start);
        return start !== -1 && end - start === path.length && url.startsWith(path, start) ? handler(req) : fetchSync(req);
      };
      nativeRoutes[path] = { GET: dispatch, HEAD: dispatch };
    };
    for (const [path, entry] of files) {
      if (path.startsWith("/assets/") && (nativeMode === "all" || (!entry.br && !entry.gz))) {
        register(path, (req) => send(entry, req));
      }
    }
    if (canFastMw && !draftPossible) {
      for (const [path, { route, entry }] of staticFast) {
        if (path.startsWith("/_optz/") || path.startsWith("/assets/") || (mcpOn && path === mcpPath) || hasDynamicGetMw(path)) continue;
        if (nativeMode === "auto" && (entry.br || entry.gz || route.revalidate !== undefined || config.server.cdnMaxAge || route.tags?.length || config.revalidation)) continue;
        register(path, (req) => {
          const current = staticFast.get(path);
          if (!draftPossible && current && !isStale(path, current.route)) return sendPublicEntry(current.foldedEntry, req.headers, req.method === "HEAD");
          return fetchSlow(req, undefined, path);
        });
      }
    }
  }

  // ---- routing ------------------------------------------------------------------------------
  function credentialResponse(res: Response, headers: Headers): Response {
    return headers.has("cookie") || headers.has("authorization") ? privateResponse(res) : res;
  }

  function sendPublicEntry(entry: StaticEntry, headers: Headers, isHead: boolean, status = 200): Response {
    return credentialResponse(sendFast(entry, headers, isHead, status), headers);
  }

  /** Dispatch a logical route, preserving draft privacy and page publication eligibility. */
  async function route(ctx: MiddlewareContext, s: RequestStore, rewrites = 0): Promise<Response> {
    const { request: req, url } = ctx;
    const p = url.pathname;
    if (hasProxies) {
      const px = proxyFor(p);
      if (px) return proxy(req, url, px);
    }
    // Leading slashes collapse to one, so "//evil.com/" redirects to "/evil.com", never to another host.
    if (p.length > 1 && p.charCodeAt(p.length - 1) === 47) return new Response(null, { status: 308, headers: { Location: "/" + p.replace(/^\/+/, "").replace(/\/+$/, "") + url.search } });
    // The request store is complete before any branch runs: draft and locale are the same for
    // pages, their data, actions and API routes.
    s.draft = draftPossible ? await isDraft(req) : false;
    if (i18n) s.locale = splitLocale(p).locale;
    if (mcpOn && p === mcpPath) return (await mcp()).handle(ctx);
    if (p.charCodeAt(1) === 95 && p.startsWith("/_optz/")) {
      if (p === "/_optz/revalidate") return receiveRevalidation(req);
      if (p.startsWith("/_optz/action/")) return action(ctx, s);
      if (p.startsWith("/_optz/data/") && p.endsWith(".json")) return data(ctx, s);
      if (p.startsWith("/_optz/og/") && p.endsWith(".png")) return og(ctx);
      if (p === "/_optz/404" && prerender) return notFound(ctx, url.searchParams.get("locale") ?? undefined);
      if (p === "/_optz/image") return F.images && platform.images ? platform.images(req, url, files) : notFound(ctx);
      if (p === "/_optz/speculation.json") {
        const spec = files.get(p);
        if (spec) return send(spec, req);
      }
      return notFound(ctx);
    }

    // Config redirects and rewrites, in route syntax.
    if (hasRedirects) {
      const r = firstMatch(redirectRules, p);
      if (r) return new Response(null, { status: r.rule.permanent ? 308 : 307, headers: { Location: fillDestination(r.rule.destination, r.params) + (r.rule.destination.includes("?") ? "" : url.search) } });
    }
    if (hasRewrites && rewrites < 4) {
      const r = firstMatch(rewriteRules, p);
      if (r) {
        const dest = new URL(fillDestination(r.rule.destination, r.params), url);
        for (const [k, v] of url.searchParams) if (!dest.searchParams.has(k)) dest.searchParams.append(k, v);
        if (dest.origin !== url.origin) {
          // Another site: proxied like a proxy prefix (headers filtered, timeout, body cap).
          return proxy(new Request(dest, req), dest, { prefix: "", rule: { target: dest.origin, timeoutMs: 30_000 }, target: new URL(dest.origin) });
        }
        const next = new Request(dest, req);
        s.url = dest;
        return route({ request: next, url: dest, locals: ctx.locals }, s, rewrites + 1);
      }
    }

    // i18n: /fr/x -> locale fr, route /x. The default locale has no prefix unless prefixDefault.
    let locale: string | undefined;
    let inner = p;
    if (i18n) {
      const sp = splitLocale(p);
      locale = sp.locale;
      inner = sp.inner;
      s.locale = locale;
      if (locale) {
        if (sp.prefixed && locale === i18n.defaultLocale && !i18n.prefixDefault) return new Response(null, { status: 308, headers: { Location: inner + url.search } });
        if (!sp.prefixed && (i18n.prefixDefault || (p === "/" && i18n.detect !== false))) {
          const cookie = req.headers.get("cookie")?.match(/(?:^|;\s*)optz-locale=([^;]+)/)?.[1];
          const want = (cookie && i18n.locales.includes(cookie) ? cookie : undefined) ?? (p === "/" && i18n.detect !== false ? pickLocale(req.headers.get("accept-language"), i18n.locales) : undefined) ?? i18n.defaultLocale;
          if (want !== i18n.defaultLocale || i18n.prefixDefault) return new Response(null, { status: 307, headers: { Location: localized(inner, want) + url.search, Vary: "Accept-Language, Cookie" } });
        }
      }
    }

    const isGetHead = req.method === "GET" || req.method === "HEAD";

    // Pages only answer GET and HEAD; a redirect left by a page is no exception.
    if (hasStaticRedirects && isGetHead) {
      const redir = manifest.redirects[p];
      if (redir) return new Response(null, { status: redir.status, headers: { Location: redir.location } });
    }

    // Intercepting routes: in-app navigation from inside their folder. X-Optz-From says which
    // page the navigation started on; it's a request header, so the page it names must be one
    // this visitor may see (the middleware lets a GET for it through) before it's rendered.
    if (hasIntercepts) {
      const claimed = req.headers.get("x-optz-swap") ? req.headers.get("x-optz-from") : null;
      const from = claimed && claimed.startsWith("/") && !claimed.startsWith("//") && (await allowedBy(claimed, req)) ? claimed.split(/[?#]/)[0] : null;
      if (from) {
        const fromInner = i18n ? splitLocale(from).inner : from;
        const headers = { "Cache-Control": "no-store", Vary: "X-Optz-From" };
        for (const slot of manifest.slots ?? []) {
          for (const ir of slot.intercepts) {
            const params = matchSegments(ir.segments, inner);
            if (!params || !ir.scope || !inScope(ir.scope, fromInner)) continue;
            const under = matchPage(fromInner);
            if (!under || under.route.kind !== "page" || !under.route.layouts.includes(slot.layout)) continue;
            const targetRoute = under.route, uparams = under.params;
            const { renderPage } = renderResolved ?? (await render());
            const input = await renderInput(targetRoute, ctx, p, fromInner, uparams, locale, false, { slot, route: ir, params });
            return finish(await renderPage(input, assets(targetRoute), config), ctx, headers);
          }
        }
        for (const ir of manifest.intercepts ?? []) {
          const params = matchSegments(ir.segments, inner);
          if (!params || !ir.scope || !inScope(ir.scope, fromInner)) continue;
          const { renderPage } = renderResolved ?? (await render());
          return finish(await renderPage(await renderInput(ir, ctx, p, inner, params, locale), assets(ir), config), ctx, headers);
        }
      }
    }

    // Direct O(1) static page / prerendered API hit in production.
    if (live && !s.draft && isGetHead) {
      const known = staticFast.get(p);
      if (store && known) await restore(p, known.route);
      const sf = staticFast.get(p);
      if (sf) {
        if (isStale(p, sf.route)) {
          const m = matchPage(inner);
          if (m) regenerate(ctx, s, sf.route, p, inner, m.params, locale);
        }
        return send(sf.entry, req);
      }
    }

    const m = matchPage(inner);
    if (!m) {
      const f = files.get(p);
      if (f && !p.endsWith(".html")) return send(f, req);
      // API clients get JSON, not the HTML not-found page.
      if (inner === "/api" || inner.startsWith("/api/")) return jsonRes({ error: "Not found" }, 404);
      return notFound(ctx, locale);
    }
    const r = m.route;
    if (r.kind === "api") {
      if (!F.api) return notFound(ctx);
      if (r.prerendered && isGetHead && live) {
        if (store) await restore(p, r);
        const f = files.get(apiStaticPath(p)) ?? files.get(manifest.apiStatic?.[p]?.file ?? "");
        if (f) {
          if (isStale(p, r)) regenerate(ctx, s, r, p, inner, m.params, locale);
          return send(f, req);
        }
      }
      const mod = modules.getSync<Record<string, unknown> & ApiModule>(r.file) ?? (await modules.load<Record<string, unknown> & ApiModule>(r.file));
      const handler = (mod[req.method] ?? (req.method === "HEAD" ? mod.GET : undefined)) as ApiHandler | undefined;
      if (typeof handler !== "function") {
        const allow = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].filter((k) => typeof mod[k] === "function" || (k === "HEAD" && typeof mod.GET === "function")).join(", ");
        return jsonRes({ error: `${req.method} isn't allowed here` }, 405, { Allow: allow });
      }
      const rc = mod.cache ?? config.cache.default;

      const tracked = isGetHead && cache && rc ? trackRequest(req, s) : req;
      const produce = () => Promise.resolve(callApi(handler, { request: tracked, url, locals: ctx.locals, params: m.params }, rc));
      // Every GET/HEAD goes through withCache, even with no response cache: it keeps responses built
      // from middleware locals private, so a CDN never shares one visitor's API answer.
      return isGetHead ? withCache(ctx, rc, produce) : produce();
    }
    if (!isGetHead) return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });

    const draft = s.draft;
    if (live && !draft && r.render === "static") {
      if (store && files.has(htmlPath(p))) await restore(p, r);
      const f = files.get(htmlPath(p));
      if (f) {
        if (isStale(p, r)) regenerate(ctx, s, r, p, inner, m.params, locale);
        return send(f, req);
      }
      if (!r.dynamicParams) return notFound(ctx, locale);
      // Params paths() didn't list: render once, keep it like a built page (bounded by the
      // cache). Shared by everyone, so rendered from an anonymous request.
      const anon = anonymous(url, p);
      const anonymousStore = appStore({ ...anon, locale, draft: false });
      const input = await als.run(anonymousStore, () => renderInput(r, anon, p, inner, m.params, locale));
      const produce = () => als.run(anonymousStore, async () => {
        const { renderPage } = renderResolved ?? (await render());
        return finish(await renderPage(input, assets(r), config), ctx);
      });
      return input.publication.respond(produce, () =>
        withCache(ctx, { maxAge: r.revalidate ?? 31536000, staleWhileRevalidate: r.revalidate ? 31536000 : undefined, tags: r.tags }, produce));
    }
    if (live && !draft && r.render === "client" && r.shell) {
      const f = files.get(r.shell);
      if (f) return send(f, req);
    }
    // Fast synchronous cache hit for warm dynamic SSR pages before allocating RenderInput.
    if (r.render === "dynamic" && !draft && cache && !s.reads && !s.setCookies?.length && !hasKeys(ctx.locals)) {
      const syncPage = modules.getSync<PageModule>(r.file);
      if (syncPage && modules.isProducerReady(r.og)) {
        const rc = syncPage.cache ?? config.cache.default;
        if (rc) {
          const hit = cache.tryHit(req, ResponseCache.key(req, url, rc));
          if (hit) return hit;
        }
      }
    }
    // Client-rendered shells are built once for every param value: no params, no loader.
    const shell = r.render === "client";
    const input = await renderInput(r, ctx, shell && prerender ? r.pattern : p, inner, shell && prerender ? {} : m.params, locale, draft);
    if (shell) input.skipLoader = true;
    const rc = r.render === "dynamic" && !draft ? (input.page.cache ?? config.cache.default) : undefined;
    const stream = F.streaming && !prerender && r.render === "dynamic" && !(cache && rc);
    const produce = async () => {
      const { renderPage } = renderResolved ?? (await render());
      return finish(await renderPage(input, assets(r), config, { stream }), ctx, draft ? { "Cache-Control": "private, no-store" } : undefined);
    };
    return input.publication.respond(produce, () => rc ? withCache(ctx, rc, produce) : produce());
  }

  /** Would the middleware let this visitor GET `path`? Runs the chain with this request's
   *  headers and a stand-in for the page (so nothing renders). */
  async function allowedBy(path: string, req: Request): Promise<boolean> {
    if (!hasMiddleware) return true;
    let u: URL;
    try {
      u = new URL(path, req.url);
    } catch {
      return false;
    }
    const headers = new Headers(req.headers);
    headers.delete("x-optz-swap");
    headers.delete("x-optz-from");
    const r = new Request(u, { headers });
    const ctx: MiddlewareContext = { request: r, url: u, locals: {} as Locals };
    try {
      const s = appStore({ request: r, url: u, locals: ctx.locals, draft: false });
      const res = await als.run(s, () => run(ctx, s, () => Promise.resolve(new Response(null, { status: 200 }))));
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  /** Resolve every protected identity before middleware runs. Dispatch still uses the transport
   *  URL, so JSON stays JSON; policies see the logical page or rewrite destination. */
  function policyUrls(url: URL): URL[] {
    const urls = new Map<string, URL>();
    const add = (u: URL) => {
      urls.set(u.href, u);
      if (i18n) {
        const inner = splitLocale(u.pathname).inner;
        if (inner !== u.pathname) { const v = new URL(u); v.pathname = inner; urls.set(v.href, v); }
      }
    };
    let u = new URL(url);
    add(u);
    for (let hops = 0; hops <= 4; hops++) {
      const data = u.pathname.startsWith("/_optz/data/") && u.pathname.endsWith(".json");
      const og = u.pathname.startsWith("/_optz/og/") && u.pathname.endsWith(".png");
      if (data || og) {
        u = new URL(u);
        const p = u.pathname.slice(data ? "/_optz/data".length : "/_optz/og".length, data ? -5 : -4);
        u.pathname = p === "/index" ? "/" : p;
        add(u);
        break; // These representations dispatch directly, without config rewrites.
      }
      if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
        u = new URL(u); u.pathname = u.pathname.replace(/\/+$/, ""); add(u); break;
      }
      if ((hasProxies && proxyFor(u.pathname)) || (hasRedirects && firstMatch(redirectRules, u.pathname)) || hops === 4) break;
      const r = hasRewrites ? firstMatch(rewriteRules, u.pathname) : null;
      if (!r) break;
      const dest = new URL(fillDestination(r.rule.destination, r.params), u);
      if (dest.origin !== url.origin) break;
      for (const [k, v] of u.searchParams) if (!dest.searchParams.has(k)) dest.searchParams.append(k, v);
      u = dest; add(u);
    }
    return [...urls.values()];
  }

  function errorResponse(req: Request, p: string, e: unknown): Response | Promise<Response> {
    console.error(`optz: ${req.method} ${p}:`, e);
    // Dev: the error overlay (file, line, source and stack), live until the next build.
    if (dev && platform.devErrorPage) return platform.devErrorPage(e, manifest.builtAt);
    return new Response("<!doctype html><meta charset=\"utf-8\"><title>Error</title><h1>Internal server error</h1>", { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  const run = (ctx: MiddlewareContext, s: RequestStore, finish?: () => Promise<Response>): Promise<Response> => {
    const customFinish = finish !== undefined;
    if (!hasMiddleware) return customFinish ? finish() : route(ctx, s);
    const p = ctx.url.pathname;
    // Fast path: when no rewrite/i18n/trailing-slash/data/og alias can produce a second policy URL,
    // skip policyUrls() and chain allocation entirely, running inside a single als.run() scope.
    if (
      !hasRewrites &&
      !i18n &&
      !(p.length > 1 && p.charCodeAt(p.length - 1) === 47) &&
      !(p.charCodeAt(1) === 95 && (p.startsWith("/_optz/data/") || p.startsWith("/_optz/og/")))
    ) {
      const len = mwEntries.length;
      let firstIdx = -1;
      for (let i = 0; i < len; i++) {
        const e = mwEntries[i];
        if (!e.matches || e.matches(p)) {
          firstIdx = i;
          break;
        }
      }
      let staticEntry: StaticEntry | undefined;
      if (
        !customFinish &&
        canFastStaticTerminal &&
        !draftPossible &&
        (ctx.request.method === "GET" || ctx.request.method === "HEAD") &&
        !(mcpOn && p === mcpPath) &&
        !(p.charCodeAt(1) === 95 && p.startsWith("/_optz/"))
      ) {
        const sf = staticFast.get(p);
        if (sf && !isStale(p, sf.route)) staticEntry = sf.entry;
      }
      if (firstIdx === -1) {
        if (staticEntry) return Promise.resolve(send(staticEntry, ctx.request));
        return customFinish ? finish() : route(ctx, s);
      }
      const tracked = canCacheResponses && !staticEntry ? trackRequest(ctx.request, s) : ctx.request;
      let policyUrl: URL | undefined;
      const mctx: MiddlewareContext = {
        request: tracked,
        get url() { return policyUrl ??= new URL(ctx.url); },
        locals: ctx.locals,
      };
      const step = (i: number): Promise<Response> => {
        while (i < len) {
          const e = mwEntries[i++];
          if (!e.matches || e.matches(p)) {
            const out = e.mw(mctx, () => step(i));
            return out instanceof Promise ? out : Promise.resolve(out);
          }
        }
        if (staticEntry) return Promise.resolve(send(staticEntry, ctx.request));
        return customFinish ? finish() : route(ctx, s);
      };
      return step(firstIdx);
    }

    const terminal = finish ?? (() => route(ctx, s));
    const urls = policyUrls(ctx.url);
    const chain: Array<{ mw: Middleware; url: URL }> = [];
    const lastUrl = urls[urls.length - 1];
    for (let j = 0; j < mwEntries.length; j++) {
      const e = mwEntries[j];
      if (e.matches) {
        for (let k = 0; k < urls.length; k++) {
          if (e.matches(urls[k].pathname)) chain.push({ mw: e.mw, url: urls[k] });
        }
      } else {
        chain.push({ mw: e.mw, url: lastUrl });
      }
    }
    const next = (i: number): Promise<Response> => {
      const step = chain[i];
      if (!step) return terminal();
      return Promise.resolve(
        step.mw({ request: trackRequest(ctx.request, s, step.url.href, canCacheResponses), url: step.url, locals: ctx.locals }, () => next(i + 1)),
      );
    };
    return next(0);
  };

  async function fetchSlow(req: Request, plat: RequestPlatform | undefined, p: string): Promise<Response> {
    const url = new URL(req.url);
    // Proxy prefixes that skip middleware go straight out; the others are proxied by route().
    if (hasProxies) {
      const px = proxyFor(p);
      if (px?.rule.bypassMiddleware) return proxy(req, url, px);
    }
    const ctx: MiddlewareContext = { request: req, url, locals: {} as Locals };
    const t0 = F.requestLog ? performance.now() : 0;
    try {
      const store = appStore({ request: req, url, locals: ctx.locals, draft: false, env: plat?.env, waitUntil: plat?.waitUntil });
      let res = await inStore(store, () => run(ctx, store));
      res = credentialResponse(res, req.headers);
      if (anyStreamed && streamed.has(ctx)) {
        const nonce = res.headers.get(NONCE);
        if (nonce) {
          res.headers.delete(NONCE);
          withNonce(res, nonce);
        }
        res = compressStreamed(req, res);
      }
      if (hasHeaderRules) {
        for (let i = 0; i < headerRules.length; i++) {
          const r = headerRules[i];
          if (!matchSegments(r.segments, p)) continue;
          const entries = r.entries;
          for (let j = 0; j < entries.length; j++) res.headers.set(entries[j][0], entries[j][1]);
        }
      }
      if (F.requestLog) console.log(`${req.method} ${p} ${res.status} ${(performance.now() - t0).toFixed(1)}ms`);
      return res;
    } catch (e) {
      return errorResponse(req, p, e);
    }
  }

  function fetchSync(req: Request, plat?: RequestPlatform): Response | Promise<Response> {
    const rawUrl = req.url;
    const start = rawUrl.indexOf("/", rawUrl.indexOf("://") + 3);
    const end = pathEnd(rawUrl, start);
    const path = start === -1 ? "/" : rawUrl.slice(start, end);
    const method = req.method;
    const isHead = method === "HEAD";
    if (path.startsWith("/assets/")) {
      const entry = files.get(path);
      return entry ? sendFast(entry, req.headers, isHead) : new Response("Not found", { status: 404 });
    }

    if (!canFastMw || draftPossible || plat || (method !== "GET" && !isHead)
      || (path.length > 1 && path.endsWith("/")) || path.startsWith("/_optz/")
      || (mcpOn && path === mcpPath) || hasDynamicGetMw(path)) {
      return fetchSlow(req, plat, path);
    }

    const headers = req.headers;
    const staticRoute = staticFast.get(path);
    if (staticRoute) {
      if (isStale(path, staticRoute.route)) return fetchSlow(req, plat, path);
      return sendPublicEntry(staticRoute.foldedEntry, headers, isHead);
    }

    if (cache) {
      const fragment = rawUrl.indexOf("#", end);
      const pathAndSearch = start === -1 ? "/" : rawUrl.slice(start, fragment === -1 ? rawUrl.length : fragment);
      const hit = cache.tryHit(req, pathAndSearch, headers);
      if (hit) return setFoldedHeaders(hit);
    }

    const match = matchPage(path);
    if (!match) {
      const entry = files.get(path);
      if (entry && !path.endsWith(".html")) return sendPublicEntry(withFolded(entry), headers, isHead);
      if (path === "/api" || path.startsWith("/api/")) {
        return credentialResponse(setFoldedHeaders(jsonRes({ error: "Not found" }, 404)), headers);
      }
      const notFound = files.get("/404.html");
      if (notFound) return sendPublicEntry(withFolded(notFound), headers, isHead, 404);
    } else if (match.route.kind === "page") {
      const shell = match.route.render === "client" && match.route.shell && files.get(match.route.shell);
      if (shell) return sendPublicEntry(withFolded(shell), headers, isHead);
    } else if (F.api && !match.route.prerendered) {
      const mod = modules.getSync<Record<string, unknown> & ApiModule>(match.route.file);
      const handler = mod?.[method] ?? (isHead ? mod?.GET : undefined);
      if (typeof handler === "function" && !(mod?.cache ?? config.cache.default)) {
        const locals = {} as Locals;
        let url: URL | undefined;
        const context: ApiContext = { request: req, params: match.params, locals, get url() { return url ??= new URL(rawUrl); } };
        const store: RequestStore = {
          services, request: req, locals, draft: false, revalidated: false, waitUntil: defaultWaitUntil,
          get url() { return context.url; },
        };
        const finalize = (res: Response) => credentialResponse(hasFoldedHeaders ? setFoldedHeaders(new Response(res.body, res)) : res, headers);
        try {
          const out = inStoreSync(store, () => callApi(handler as ApiHandler, context));
          return out instanceof Response ? finalize(out) : out.then(finalize).catch((error) => errorResponse(req, path, error));
        } catch (error) {
          return errorResponse(req, path, error);
        }
      }
    }
    return fetchSlow(req, plat, path);
  }

  async function fetch(req: Request, plat?: RequestPlatform): Promise<Response> {
    return fetchSync(req, plat);
  }

  return {
    fetch,
    fetchSync,
    nativeRoutes,
    applyRevalidation: applyChange,
    setRevalidationListener: (fn) => { revalidationListener = fn; },
    cache,
  };
}
