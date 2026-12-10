import type { Middleware } from "./types";
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

function checkSameOrigin(request: Request, expectedOrigin: string): void {
  if (SAFE.has(request.method)) return;
  const rawOrigin = request.headers.get("origin");
  let actual: string | undefined;
  if (rawOrigin) {
    if (rawOrigin === expectedOrigin) actual = rawOrigin;
    else {
      try { actual = new URL(rawOrigin).origin; } catch {}
    }
  }
  if (actual !== expectedOrigin || request.headers.get("sec-fetch-site") === "cross-site") {
    throw new Response("Cross-origin mutation denied", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
}

/** Browser CSRF defense for cookie-authenticated mutations. Use the configured public origin. */
export function assertSameOrigin(request: Request, origin: string): void {
  if (SAFE.has(request.method)) return;
  checkSameOrigin(request, new URL(origin).origin);
}

/** Internal marker for middleware that is a pure passthrough on safe methods (GET, HEAD, OPTIONS). */
export const SAFE_NOOP = Symbol("optz.safeNoop");

export const csrf = (origin: string): Middleware => {
  const expectedOrigin = new URL(origin).origin;
  const mw: Middleware = (ctx, next) => {
    if (SAFE.has(ctx.request.method)) return next();
    try {
      checkSameOrigin(ctx.request, expectedOrigin);
    } catch (error) {
      if (error instanceof Response) return error;
      throw error;
    }
    return next();
  };
  Object.defineProperty(mw, SAFE_NOOP, { value: true });
  return mw;
};

/** Internal marker for middleware that unconditionally sets a fixed map of response headers. */
export const STATIC_HEADERS = Symbol("optz.staticHeaders");

export function secureHeaders(headers: Record<string, string> = {}): Middleware {
  const merged: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    ...headers,
  };
  const entries = Object.entries(merged);
  const mw: Middleware = async (_ctx, next) => {
    const res = await next();
    const out = new Response(res.body, res);
    for (const [name, value] of entries) out.headers.set(name, value);
    return out;
  };
  Object.defineProperty(mw, STATIC_HEADERS, { value: merged });
  return mw;
}

export function cors(options: { origins: readonly string[]; credentials?: boolean; methods?: string[]; headers?: string[] }): Middleware {
  if (options.origins.includes("*")) throw new TypeError("Use explicit CORS origins");
  const allowed = new Set(options.origins.map((o) => new URL(o).origin));
  const methods = options.methods ?? ["GET", "POST", "PUT", "PATCH", "DELETE"];
  const methodSet = new Set(methods);
  const allowMethods = methods.join(", ");
  const allowedHeaders = (options.headers ?? ["content-type"]).map((h) => h.toLowerCase());
  const allowedHeaderSet = new Set(allowedHeaders);
  const allowHeaders = allowedHeaders.join(", ");
  const credentials = !!options.credentials;
  return async (ctx, next) => {
    const origin = ctx.request.headers.get("origin");
    if (!origin) return next();
    if (!allowed.has(origin)) return new Response(null, { status: 403 });
    const reqMethod = ctx.request.method === "OPTIONS" ? ctx.request.headers.get("access-control-request-method") : null;
    const preflight = reqMethod !== null;
    if (preflight) {
      if (!methodSet.has(reqMethod)) return new Response(null, { status: 403 });
      const rawReqHeaders = ctx.request.headers.get("access-control-request-headers");
      if (rawReqHeaders) {
        const parts = rawReqHeaders.split(",");
        for (let i = 0; i < parts.length; i++) {
          const h = parts[i].trim().toLowerCase();
          if (h && !allowedHeaderSet.has(h)) return new Response(null, { status: 403 });
        }
      }
      const res = new Response(null, { status: 204 });
      res.headers.append("Vary", "Origin");
      res.headers.set("Access-Control-Allow-Origin", origin);
      if (credentials) res.headers.set("Access-Control-Allow-Credentials", "true");
      res.headers.set("Access-Control-Allow-Methods", allowMethods);
      res.headers.set("Access-Control-Allow-Headers", allowHeaders);
      res.headers.append("Vary", "Access-Control-Request-Method, Access-Control-Request-Headers");
      return res;
    }
    const res = await next();
    const out = new Response(res.body, res);
    out.headers.append("Vary", "Origin");
    out.headers.set("Access-Control-Allow-Origin", origin);
    if (credentials) out.headers.set("Access-Control-Allow-Credentials", "true");
    return out;
  };
}

/** Fixed-window limiter. Bound cardinality; refuse new keys when full rather than evict active limits. */
export function createRateLimiter(options: { limit: number; windowMs: number; maxKeys?: number; now?: () => number }) {
  const { limit, windowMs, maxKeys = 10000, now = Date.now } = options;
  if (![limit, windowMs, maxKeys].every((n) => Number.isSafeInteger(n) && n > 0)) throw new TypeError("Invalid rate limit");
  const windows = new Map<string, { count: number; expires: number }>();
  return {
    consume(key: string) {
      if (typeof key !== "string" || key.length > 256) throw new TypeError("Rate-limit keys must be at most 256 characters");
      const time = now();
      for (const [id, entry] of windows) { if (entry.expires > time) break; windows.delete(id); }
      let entry = windows.get(key);
      if (!entry) {
        if (windows.size >= maxKeys) return { allowed: false, remaining: 0, retryAfter: Math.max(1, Math.ceil(((windows.values().next().value?.expires ?? time + windowMs) - time) / 1000)) };
        windows.set(key, entry = { count: 0, expires: time + windowMs });
      }
      const allowed = entry.count < limit;
      if (allowed) entry.count++;
      return { allowed, remaining: Math.max(0, limit - entry.count), retryAfter: Math.max(1, Math.ceil((entry.expires - time) / 1000)) };
    },
    get size() { return windows.size; },
  };
}
