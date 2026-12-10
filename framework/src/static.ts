// In-memory static files: body plus brotli and gzip copies and an ETag, served with a map
// lookup. Web-standard code only, so the same serving logic runs on Bun, Node, Deno and in
// edge workers.
import { selectEncoding } from "./encoding";

export interface StaticEntry {
  body: Uint8Array;
  br?: Uint8Array;
  gz?: Uint8Array;
  type: string;
  etag: string;
  cache: string;
  /** Extra response headers (e.g. Speculation-Rules on HTML pages). */
  headers?: Record<string, string>;
}

export const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  woff2: "font/woff2",
  woff: "font/woff",
  pdf: "application/pdf",
  map: "application/json",
  webmanifest: "application/manifest+json",
};

export const typeOf = (path: string) =>
  path.endsWith("/_optz/speculation.json") ? "application/speculationrules+json" : (TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream");

export const cacheFor = (url: string) =>
  url.startsWith("/assets/") ? "public, max-age=31536000, immutable" : /\.(html|json)$/.test(url) || url.startsWith("/_optz/api/") ? "no-cache" : "public, max-age=3600";

const encoder = new TextEncoder();
const IS_BUN = typeof Bun !== "undefined";

/** 64-bit FNV-1a, base36: a fast, portable ETag hash. */
export function fnv(data: Uint8Array | string): string {
  const b = typeof data === "string" ? encoder.encode(data) : data;
  let h1 = 0x811c9dc5,
    h2 = 0x050c5d1f;
  for (let i = 0; i < b.length; i++) {
    h1 = Math.imul(h1 ^ b[i], 0x01000193);
    h2 = Math.imul(h2 ^ b[i], 0x01000193) ^ (h1 >>> 7);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

/** Keep application headers when freezing an API response, but rebuild its transport headers. */
export function prerenderHeaders(headers: Headers): Record<string, string> {
  if (headers.has("set-cookie") || /(?:^|[,\s])(?:private|no-store)(?:[,\s=]|$)/i.test(headers.get("cache-control") ?? "")) {
    throw new Error("Prerendered API responses must be public and must not set cookies");
  }
  const connection = new Set((headers.get("connection") ?? "").toLowerCase().split(",").map(h => h.trim()));
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (!connection.has(name) && !/^(connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade|content-type|content-encoding|content-length|etag|age|vary)$/i.test(name)) out[name] = value;
  });
  out.vary = [...new Set(["accept-encoding", ...(headers.get("vary") ?? "").toLowerCase().split(",").map(h => h.trim()).filter(Boolean)])].join(", ");
  return out;
}

interface Representation {
  body: Uint8Array;
  headers: Headers;
  ok?: Response;
  missing?: Response;
}

interface PreparedStatic {
  cache: string;
  type: string;
  etag: string;
  sourceHeaders?: Record<string, string>;
  identity: Representation;
  br?: Representation;
  gzip?: Representation;
  notModified?: Response;
}

const prepared = new WeakMap<StaticEntry, PreparedStatic>();

function prepare(entry: StaticEntry): PreparedStatic {
  const current = prepared.get(entry);
  if (current && current.cache === entry.cache && current.type === entry.type && current.etag === entry.etag
    && current.sourceHeaders === entry.headers && current.identity.body === entry.body
    && current.br?.body === entry.br && current.gzip?.body === entry.gz) return current;

  const headers = new Headers({ "Content-Type": entry.type, "Cache-Control": entry.cache, ETag: entry.etag, Vary: "Accept-Encoding" });
  for (const [name, value] of Object.entries(entry.headers ?? {})) headers.set(name, value);
  const vary = headers.get("vary")?.toLowerCase().split(",").map((name) => name.trim());
  if (!vary?.includes("accept-encoding") && !vary?.includes("*")) headers.append("Vary", "Accept-Encoding");
  const compressed = (body: Uint8Array | undefined, encoding: string): Representation | undefined => {
    if (!body) return;
    const encoded = new Headers(headers);
    encoded.set("Content-Encoding", encoding);
    return { body, headers: encoded };
  };
  const next = {
    cache: entry.cache, type: entry.type, etag: entry.etag, sourceHeaders: entry.headers,
    identity: { body: entry.body, headers },
    br: compressed(entry.br, "br"),
    gzip: compressed(entry.gz, "gzip"),
  };
  prepared.set(entry, next);
  return next;
}

const NOT_ACCEPTABLE_HEADERS = new Headers({ Vary: "Accept-Encoding" });

/** Serve a built representation using already-read request headers. */
export function sendFast(entry: StaticEntry, reqHeaders: Headers, isHead: boolean, status = 200, extra?: Record<string, string>): Response {
  const encoding = selectEncoding(reqHeaders.get("accept-encoding"), !!entry.br, !!entry.gz);
  if (!encoding) return new Response(isHead ? null : "No acceptable content encoding", { status: 406, headers: NOT_ACCEPTABLE_HEADERS });

  const snapshot = prepare(entry);
  const notModified = status === 200 && reqHeaders.get("if-none-match") === entry.etag;
  const representation = notModified ? snapshot.identity : snapshot[encoding]!;
  if (extra) {
    const headers = new Headers(representation.headers);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    const body = (isHead || notModified) ? null : representation.body as BodyInit;
    return new Response(body, { status: notModified ? 304 : status, headers });
  }
  if (notModified) return (snapshot.notModified ??= new Response(null, { status: 304, headers: representation.headers })).clone();
  if (isHead) return new Response(null, { status, headers: representation.headers });

  const init = { status, headers: representation.headers };
  const body = representation.body as BodyInit;
  if (IS_BUN) {
    if (status === 200) return (representation.ok ??= new Response(body, init)).clone();
    if (status === 404) return (representation.missing ??= new Response(body, init)).clone();
  }
  return new Response(body, init);
}

export function send(entry: StaticEntry, req: Request, status = 200, extra?: Record<string, string>): Response {
  return sendFast(entry, req.headers, req.method === "HEAD", status, extra);
}
