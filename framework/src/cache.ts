// In-memory LRU for cacheable pages, data and API responses. Cold requests coalesce
// only when their inputs agree. Warm requests use the configured and observed Vary fields.
import { BodyLimitError, readBody } from "./body";
import { MAX_STORE_TTL_MS, type CacheStore } from "./cache-store";
import { selectEncoding } from "./encoding";
import { fnv } from "./static";
import type { RouteCache } from "./types";

export interface Compressors {
  hash?: (b: Uint8Array) => string;
  gzip?: (b: Uint8Array) => Uint8Array;
  brotli?: (b: Uint8Array) => Uint8Array;
}

const IS_BUN = typeof Bun !== "undefined";
const STRIP_HEADERS = /^(?:content-encoding|content-length|etag|cache-control|age|vary)$/i;
const COMPRESSIBLE = /text|json|javascript|xml|svg/;
const PERSONAL = /^(cookie|authorization|\*)$/i;
const NOT_ACCEPTABLE_HEADERS = new Headers({ Vary: "Accept-Encoding" });

interface Entry {
  key: string;
  variant?: VariantGroup;
  headers: [string, string][];
  body: Uint8Array;
  gz?: Uint8Array;
  br?: Uint8Array;
  etag: string;
  storedAt: number;
  maxAgeMs: number;
  swrMs: number;
  rc: RouteCache;
  cacheControlStr: string;
  varyStr: string;
  bytes: number;
  cachedAgeSec: number;
  rawH?: Headers;
  brH?: Headers;
  gzH?: Headers;
  tplRaw?: Response;
  tplBr?: Response;
  tplGz?: Response;
  tpl304?: Response;
}

interface Inflight {
  key: string;
  promise: Promise<Entry | Response>;
  rc: RouteCache;
}

interface VariantGroup {
  base: string;
  vary: string[];
  keys: Set<string>;
}

/** A second level behind the memory map: read on a cold miss, written after a fill. */
export interface PersistOptions {
  store: CacheStore;
  /** Put in front of every store key (OPTZ ties it to the build). */
  namespace: string;
  /** Store tags for an entry, so revalidatePath/revalidateTag reach it. */
  tags: (key: string, rc: RouteCache) => string[];
  onError?: (error: unknown) => void;
}

export interface CacheStats {
  hits: number;
  stale: number;
  misses: number;
  entries: number;
  bytes: number;
}

function requestKey(req: Request, key: string): string {
  // Keep origins separate even when they share the same application and route table.
  return key + "\0" + req.method + "\0" + req.url;
}

function coldKey(req: Request, base: string): string {
  let key = base;
  req.headers.forEach((v, k) => {
    if (k !== "accept-encoding" && k !== "if-none-match") key += "\0" + k + ":" + v;
  });
  return key;
}

function varyKey(headers: Headers, base: string, vary: string[]): string {
  let key = base;
  for (const name of vary) {
    // Missing and explicitly empty headers can mean different things to a producer.
    const value = headers.get(name);
    key += "\n" + name + (value === null ? "" : ":" + value);
  }
  return key;
}

export class ResponseCache {
  private map = new Map<string, Entry>();
  private variants = new Map<string, VariantGroup>();
  private inflight = new Map<string, Inflight>();
  private tailKey: string | undefined;
  /** Bumped by invalidate(): renders that started earlier don't store their result. */
  private generation = 0;
  private bytes = 0;
  readonly stats: CacheStats = { hits: 0, stale: 0, misses: 0, entries: 0, bytes: 0 };
  private writes = new Set<Promise<unknown>>();

  constructor(
    private maxEntries: number,
    private maxBytes: number,
    private z: Compressors = {},
    private persist?: PersistOptions,
  ) {}

  /** Resolves once the store writes started so far have finished. */
  async flush(): Promise<void> {
    while (this.writes.size) await Promise.all(this.writes);
  }

  /** Drops matching entries and lets the next request start a new render. */
  invalidate(drop: (key: string, rc: RouteCache) => boolean) {
    this.generation++;
    for (const [storedKey, entry] of this.map) if (drop(entry.key, entry.rc)) this.remove(storedKey, entry);
    for (const [inflightKey, fill] of this.inflight) if (drop(fill.key, fill.rc)) this.inflight.delete(inflightKey);
    this.stats.entries = this.map.size;
    this.stats.bytes = this.bytes;
  }

  static key(req: Request, url: URL, rc: RouteCache): string {
    const path = url.pathname + url.search;
    return rc.vary?.length ? varyKey(req.headers, path, rc.vary) : path;
  }

  private lookupKey(headers: Headers, base: string): string {
    const group = this.variants.size ? this.variants.get(base) : undefined;
    return group ? varyKey(headers, base, group.vary) : base;
  }

  /** Synchronous fresh-hit lookup for dispatch paths that already know the cache key. */
  tryHit(req: Request, key: string, headers = req.headers): Response | null {
    if (!this.map.size || headers.has("cookie") || headers.has("authorization")) return null;
    const lookupKey = this.lookupKey(headers, requestKey(req, key));
    const hit = this.map.get(lookupKey);
    if (!hit) return null;
    const elapsed = Date.now() - hit.storedAt;
    if (elapsed >= hit.maxAgeMs) return null;
    this.touch(lookupKey, hit);
    this.stats.hits++;
    return respond(hit, req, headers, elapsed);
  }

  /** Serves `key` from the cache, or produces, stores and serves it. */
  async handle(req: Request, key: string, rc: RouteCache, produce: () => Promise<Response>): Promise<Response> {
    const headers = req.headers;
    if (headers.has("cookie") || headers.has("authorization")) return privateResponse(await produce());
    if (rc.vary?.some((name) => PERSONAL.test(name))) return privateResponse(await produce());
    if (this.maxEntries <= 0) return produce();

    const base = requestKey(req, key);
    const lookupKey = this.lookupKey(headers, base);
    const hit = this.map.get(lookupKey);
    if (hit) {
      const elapsed = Date.now() - hit.storedAt;
      if (elapsed < hit.maxAgeMs) {
        this.touch(lookupKey, hit);
        this.stats.hits++;
        return respond(hit, req, headers, elapsed);
      }
      if (elapsed < hit.maxAgeMs + hit.swrMs) {
        this.touch(lookupKey, hit);
        this.stats.stale++;
        // One background refresh per stored entry: clients that share this entry share its refresh,
        // whatever other request headers they send.
        const pendingKey = "\0swr\0" + lookupKey;
        if (!this.inflight.has(pendingKey)) this.fill(req, key, base, pendingKey, rc, produce, false);
        return respond(hit, req, headers, elapsed);
      }
    }

    this.stats.misses++;
    const pendingKey = coldKey(req, base);
    const running = this.inflight.get(pendingKey);
    if (running) {
      const result = await running.promise;
      return result instanceof Response ? produce() : respond(result, req, headers, Date.now() - result.storedAt);
    }
    const result = await this.fill(req, key, base, pendingKey, rc, produce).promise;
    return result instanceof Response ? result : respond(result, req, headers, Date.now() - result.storedAt);
  }

  private fill(req: Request, key: string, base: string, pendingKey: string, rc: RouteCache, produce: () => Promise<Response>, cold = true): Inflight {
    const generation = this.generation;
    const promise = this.buildEntry(req, key, base, rc, produce, generation, cold).finally(() => {
      if (this.inflight.get(pendingKey)?.promise === promise) this.inflight.delete(pendingKey);
    });
    const running = { key, rc, promise };
    this.inflight.set(pendingKey, running);
    void promise.catch(() => {});
    return running;
  }

  /** An entry another process (or this one, before a restart) rendered, if it's still usable. */
  private async fromStore(key: string, base: string, rc: RouteCache, generation: number): Promise<Entry | undefined> {
    const persist = this.persist!;
    let stored;
    try {
      stored = await persist.store.get(persist.namespace + base);
    } catch (error) {
      persist.onError?.(error);
      return undefined;
    }
    if (!stored) return undefined;
    const meta = stored.meta as { headers?: [string, string][]; vary?: string } | undefined;
    const elapsed = Date.now() - stored.storedAt;
    if (!Array.isArray(meta?.headers) || elapsed < 0 || elapsed >= (rc.maxAge + (rc.staleWhileRevalidate ?? 0)) * 1000) return undefined;
    const body = stored.body;
    const contentType = meta.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
    const compress = body.length > 512 && COMPRESSIBLE.test(contentType);
    const gz = compress ? this.z.gzip?.(body) : undefined;
    const br = compress ? this.z.brotli?.(body) : undefined;
    const entry: Entry = {
      key, headers: meta.headers, body, gz, br, rc,
      etag: `"${(this.z.hash ?? fnv)(body)}"`,
      storedAt: stored.storedAt,
      maxAgeMs: rc.maxAge * 1000,
      swrMs: (rc.staleWhileRevalidate ?? 0) * 1000,
      cacheControlStr: cacheControl(rc),
      varyStr: meta.vary ?? "Accept-Encoding",
      bytes: body.length + (gz?.length ?? 0) + (br?.length ?? 0) + base.length,
      cachedAgeSec: -1,
    };
    if (generation !== this.generation || this.variants.has(base) || entry.bytes >= this.maxBytes / 4) return undefined;
    this.store(base, entry);
    return entry;
  }

  private write(base: string, entry: Entry) {
    const persist = this.persist!;
    const task = persist.store
      .set(persist.namespace + base, { body: entry.body, storedAt: entry.storedAt, meta: { headers: entry.headers, vary: entry.varyStr } }, {
        ttlMs: Math.min(entry.maxAgeMs + entry.swrMs, MAX_STORE_TTL_MS),
        tags: persist.tags(entry.key, entry.rc),
      })
      .catch((error) => persist.onError?.(error))
      .finally(() => this.writes.delete(task));
    this.writes.add(task);
  }

  private async buildEntry(req: Request, key: string, base: string, rc: RouteCache, produce: () => Promise<Response>, generation: number, cold: boolean): Promise<Entry | Response> {
    // Cold misses only: a stale-while-revalidate refresh has to render. A learned variant group
    // means this base is keyed by more headers than the store knows.
    if (cold && this.persist && !this.variants.has(base)) {
      const stored = await this.fromStore(key, base, rc, generation);
      if (stored) return stored;
    }
    const res = await produce();
    const vary = (res.headers.get("vary") ?? "").toLowerCase().split(",")
      .map((name) => name.trim()).filter((name) => name && name !== "accept-encoding");
    if (res.status !== 200 || res.headers.has("set-cookie") || /no-store|private/i.test(res.headers.get("cache-control") ?? "") || vary.some((name) => PERSONAL.test(name))) return res;
    const encoding = res.headers.get("content-encoding")?.trim().toLowerCase();
    if (encoding && encoding !== "identity" && encoding !== "gzip") return res;

    const limit = Math.floor(this.maxBytes / 4) - base.length;
    if (limit <= 0 || Number(res.headers.get("content-length")) > limit) return res;
    let body: Uint8Array;
    try {
      // Sample a bounded clone so an oversized response can still stream to its caller.
      const stream = res.clone().body;
      const decoded = encoding === "gzip" && stream ? stream.pipeThrough(new DecompressionStream("gzip")) : stream;
      body = await readBody(decoded, limit);
    } catch (error) {
      if (error instanceof BodyLimitError) return res;
      throw error;
    }
    void res.body?.cancel().catch(() => {});

    const headers: [string, string][] = [];
    res.headers.forEach((value, name) => {
      if (!STRIP_HEADERS.test(name)) headers.push([name, value]);
    });
    const contentType = res.headers.get("content-type") ?? "";
    const compress = encoding === "gzip" || (body.length > 512 && COMPRESSIBLE.test(contentType));
    const gz = compress ? this.z.gzip?.(body) : undefined;
    const br = compress ? this.z.brotli?.(body) : undefined;

    const configured = (rc.vary ?? []).map((name) => name.toLowerCase());
    let group = this.variants.get(base);
    const extra = [...new Set([...(group?.vary ?? []), ...vary.filter((name) => !configured.includes(name))])].sort();
    const mergedVary = new Set(["Accept-Encoding", ...configured.filter((name) => name !== "accept-encoding"), ...extra]);
    const storeKey = extra.length ? varyKey(req.headers, base, extra) : base;
    const entry: Entry = {
      key, headers, body, gz, br, rc,
      etag: `"${(this.z.hash ?? fnv)(body)}"`,
      storedAt: Date.now(),
      maxAgeMs: rc.maxAge * 1000,
      swrMs: (rc.staleWhileRevalidate ?? 0) * 1000,
      cacheControlStr: cacheControl(rc),
      varyStr: [...mergedVary].join(", "),
      bytes: body.length + (gz?.length ?? 0) + (br?.length ?? 0) + storeKey.length,
      cachedAgeSec: -1,
    };
    if (generation === this.generation && entry.bytes < this.maxBytes / 4) {
      if (extra.length > (group?.vary.length ?? 0)) {
        // Existing bodies were keyed using fewer headers.
        if (group) {
          for (const previousKey of group.keys) this.remove(previousKey, this.map.get(previousKey)!);
        } else {
          const previous = this.map.get(base);
          if (previous) this.remove(base, previous);
        }
        group = { base, vary: extra, keys: new Set() };
        this.variants.set(base, group);
      }
      entry.variant = group;
      this.store(storeKey, entry);
      // Only entries keyed by the route's own `vary` go to the store: a fresh process can't know
      // the extra headers a response's Vary taught this one.
      if (this.persist && storeKey === base) this.write(base, entry);
    }
    return entry;
  }

  private touch(key: string, entry: Entry) {
    if (this.tailKey === key) return;
    this.map.delete(key);
    this.map.set(key, entry);
    this.tailKey = key;
  }

  private store(key: string, entry: Entry) {
    const previous = this.map.get(key);
    if (previous) this.bytes -= previous.bytes;
    this.map.delete(key);
    this.map.set(key, entry);
    this.tailKey = key;
    entry.variant?.keys.add(key);
    this.bytes += entry.bytes;
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldest, oldEntry] = this.map.entries().next().value!;
      this.remove(oldest, oldEntry);
    }
    this.stats.entries = this.map.size;
    this.stats.bytes = this.bytes;
  }

  private remove(key: string, entry: Entry) {
    this.map.delete(key);
    if (this.tailKey === key) this.tailKey = undefined;
    this.bytes -= entry.bytes;
    const group = entry.variant;
    if (group) {
      group.keys.delete(key);
      if (!group.keys.size) this.variants.delete(group.base);
    }
  }

  clear() {
    this.generation++;
    this.inflight.clear();
    this.map.clear();
    this.variants.clear();
    this.tailKey = undefined;
    this.bytes = 0;
    this.stats.entries = this.stats.bytes = 0;
  }
}

export function cacheControl(rc: RouteCache) {
  // Responses that differ per user may be cached here (keyed by that header) but never by a CDN.
  if ((rc.vary ?? []).some((v) => PERSONAL.test(v))) return "private, max-age=0";
  return `public, max-age=0, s-maxage=${rc.maxAge}${rc.staleWhileRevalidate ? `, stale-while-revalidate=${rc.staleWhileRevalidate}` : ""}`;
}

function buildEntryHeaders(e: Entry, ageSec: number, encoding?: "br" | "gzip"): Headers {
  const h = new Headers(e.headers);
  h.set("ETag", e.etag);
  h.set("Cache-Control", e.cacheControlStr);
  h.set("Age", String(ageSec));
  h.set("Vary", e.varyStr);
  if (encoding) h.set("Content-Encoding", encoding);
  return h;
}

function respond(e: Entry, req: Request, headers: Headers, elapsedMs = 0): Response {
  const hasBr = e.br !== undefined;
  const hasGz = e.gz !== undefined;
  const encoding = selectEncoding(headers.get("accept-encoding"), hasBr, hasGz);
  if (encoding === null) return new Response("No acceptable content encoding", { status: 406, headers: NOT_ACCEPTABLE_HEADERS });

  const ageSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (e.cachedAgeSec !== ageSec) {
    e.cachedAgeSec = ageSec;
    e.rawH = undefined;
    e.brH = undefined;
    e.gzH = undefined;
    e.tplRaw = undefined;
    e.tplBr = undefined;
    e.tplGz = undefined;
    e.tpl304 = undefined;
  }

  if (headers.get("if-none-match") === e.etag) {
    if (IS_BUN) {
      return (e.tpl304 ??= new Response(null, { status: 304, headers: (e.rawH ??= buildEntryHeaders(e, ageSec)) })).clone();
    }
    return new Response(null, { status: 304, headers: (e.rawH ??= buildEntryHeaders(e, ageSec)) });
  }

  const isBr = hasBr && encoding === "br";
  const isGz = !isBr && hasGz && encoding === "gzip";

  const isHead = req.method === "HEAD";
  if (IS_BUN && !isHead) {
    if (isBr) return (e.tplBr ??= new Response(e.br as BodyInit, { status: 200, headers: (e.brH ??= buildEntryHeaders(e, ageSec, "br")) })).clone();
    if (isGz) return (e.tplGz ??= new Response(e.gz as BodyInit, { status: 200, headers: (e.gzH ??= buildEntryHeaders(e, ageSec, "gzip")) })).clone();
    return (e.tplRaw ??= new Response(e.body as BodyInit, { status: 200, headers: (e.rawH ??= buildEntryHeaders(e, ageSec)) })).clone();
  }

  const h = isBr ? (e.brH ??= buildEntryHeaders(e, ageSec, "br")) : isGz ? (e.gzH ??= buildEntryHeaders(e, ageSec, "gzip")) : (e.rawH ??= buildEntryHeaders(e, ageSec));
  const body = isHead ? null : ((isBr ? e.br! : isGz ? e.gz! : e.body) as BodyInit);
  return new Response(body, { status: 200, headers: h });
}

/** Preserve the original response, which may have immutable or reusable headers. */
export function privateResponse(res: Response): Response {
  if (res.headers.get("cache-control") === "private, no-store") return res;
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "private, no-store");
  return out;
}
