// A second cache level behind the in-memory ones (ISR pages and the response cache), so a
// restart, a deploy or a new instance doesn't start cold. Memory stays the first level: the
// store is read once on a miss and written when a fill finishes, never on a warm hit.
//
// Runtime-neutral: no Node or Bun imports here (the handler runs on the edge too). The disk and
// Redis stores live in their own modules and import what they need when first used.

/** What a store keeps for one key. `meta` must survive JSON. */
export interface StoredEntry {
  body: Uint8Array;
  /** Milliseconds since the epoch, when the response was rendered. */
  storedAt: number;
  meta?: Record<string, unknown>;
}

export interface CacheSetOptions {
  /** Drop the entry after this many milliseconds. */
  ttlMs?: number;
  /** `deleteTags()` with any of these drops the entry. */
  tags?: string[];
}

/**
 * Where ISR pages and cached responses are kept between restarts. Implementations should be
 * safe to share between processes and hosts. Every method may fail: OPTZ logs the error and
 * carries on with memory alone.
 */
export interface CacheStore {
  get(key: string): Promise<StoredEntry | undefined>;
  set(key: string, entry: StoredEntry, options?: CacheSetOptions): Promise<void>;
  delete(keys: string[]): Promise<void>;
  deleteTags(tags: string[]): Promise<void>;
}

/** Longest a stored entry lives without being written again (30 days). */
export const MAX_STORE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// ---- tags -----------------------------------------------------------------------------------
// Entries carry one tag for their path and one for each enclosing directory, so
// revalidatePath(p) and revalidatePath(p, "layout") map onto deleteTags(). User tags are
// namespaced so they can't collide with those.

export function pathTags(path: string): string[] {
  const out = ["p:" + path];
  // "/a/b/c" sits under "/", "/a/" and "/a/b/".
  let i = 0;
  while ((i = path.indexOf("/", i)) !== -1 && i < path.length - 1) {
    out.push("d:" + path.slice(0, i + 1));
    i++;
  }
  return out;
}

export const userTag = (tag: string) => "t:" + tag;

/** The store tags that a revalidatePath / revalidateTag change drops. */
export function changeTags(change: { paths: { path: string; prefix?: boolean }[]; tags: string[] }): string[] {
  const out: string[] = [];
  for (const { path, prefix } of change.paths) {
    out.push("p:" + path);
    if (prefix) out.push("d:" + (path === "/" ? "/" : path + "/"));
  }
  for (const tag of change.tags) out.push(userTag(tag));
  return out;
}

// ---- encoding, for stores that keep bytes ----------------------------------------------------

const MAGIC = [0x4f, 0x43, 0x53, 0x31]; // "OCS1"
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Header {
  key: string;
  storedAt: number;
  expiresAt?: number;
  tags?: string[];
  meta?: Record<string, unknown>;
}

/** One buffer: magic, header length, JSON header, body. */
export function encodeEntry(key: string, entry: StoredEntry, options: CacheSetOptions = {}, now = Date.now()): Uint8Array {
  const header: Header = { key, storedAt: entry.storedAt };
  if (options.ttlMs !== undefined) header.expiresAt = now + options.ttlMs;
  if (options.tags?.length) header.tags = options.tags;
  if (entry.meta) header.meta = entry.meta;
  const json = encoder.encode(JSON.stringify(header));
  const out = new Uint8Array(8 + json.length + entry.body.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, json.length);
  out.set(json, 8);
  out.set(entry.body, 8 + json.length);
  return out;
}

/** Undefined for bytes that aren't an entry, belong to another key, or have expired. */
export function decodeEntry(bytes: Uint8Array, key: string, now = Date.now()): (StoredEntry & { expiresAt?: number; tags?: string[] }) | undefined {
  if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) return undefined;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4);
  if (8 + length > bytes.length) return undefined;
  let header: Header;
  try {
    header = JSON.parse(decoder.decode(bytes.subarray(8, 8 + length)));
  } catch {
    return undefined;
  }
  if (header.key !== key || typeof header.storedAt !== "number") return undefined;
  if (header.expiresAt !== undefined && header.expiresAt <= now) return undefined;
  return { body: bytes.slice(8 + length), storedAt: header.storedAt, meta: header.meta, expiresAt: header.expiresAt, tags: header.tags };
}

// ---- memory ---------------------------------------------------------------------------------

export interface MemoryStoreOptions {
  /** Largest total body size kept; the least recently written go first. Default 64 MB. */
  maxBytes?: number;
}

/**
 * A store in this process's memory. It doesn't survive a restart; it's here for tests, and for
 * sharing one store between several apps in the same process.
 */
export function memoryStore(options: MemoryStoreOptions = {}): CacheStore {
  const maxBytes = options.maxBytes ?? 64 << 20;
  const entries = new Map<string, { entry: StoredEntry; expiresAt?: number; tags: string[] }>();
  const byTag = new Map<string, Set<string>>();
  let bytes = 0;
  const drop = (key: string) => {
    const held = entries.get(key);
    if (!held) return;
    entries.delete(key);
    bytes -= held.entry.body.length;
    for (const tag of held.tags) {
      const keys = byTag.get(tag);
      keys?.delete(key);
      if (keys && !keys.size) byTag.delete(tag);
    }
  };
  return {
    async get(key) {
      const held = entries.get(key);
      if (!held) return undefined;
      if (held.expiresAt !== undefined && held.expiresAt <= Date.now()) {
        drop(key);
        return undefined;
      }
      return held.entry;
    },
    async set(key, entry, opts = {}) {
      drop(key);
      if (entry.body.length > maxBytes) return;
      const tags = opts.tags ?? [];
      entries.set(key, { entry, expiresAt: opts.ttlMs === undefined ? undefined : Date.now() + opts.ttlMs, tags });
      bytes += entry.body.length;
      for (const tag of tags) {
        let keys = byTag.get(tag);
        if (!keys) byTag.set(tag, (keys = new Set()));
        keys.add(key);
      }
      while (bytes > maxBytes) drop(entries.keys().next().value!);
    },
    async delete(keys) {
      for (const key of keys) drop(key);
    },
    async deleteTags(tags) {
      for (const tag of tags) for (const key of [...(byTag.get(tag) ?? [])]) drop(key);
    },
  };
}
