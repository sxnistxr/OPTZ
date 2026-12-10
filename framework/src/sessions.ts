// Optional opaque sessions: portable storage contract, no database or auth provider in core.
import { serializeCookie } from "./server-api";

/** expiresAt is milliseconds since the Unix epoch. Store only the minimum application identity. */
export interface Session<T> { data: T; expiresAt: number }
export interface SessionStore<T> {
  get(key: string): Session<T> | undefined | Promise<Session<T> | undefined>;
  set(key: string, value: Session<T>): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const hex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
  return out;
};

const hasBunHasher = typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function";
const encoder = new TextEncoder();

function digestSyncOrAsync(token: string): string | Promise<string> {
  if (hasBunHasher) {
    return new Bun.CryptoHasher("sha256").update(token).digest("hex");
  }
  return crypto.subtle.digest("SHA-256", encoder.encode(token)).then((b) => hex(new Uint8Array(b)));
}

function isHex64(s: string): boolean {
  if (s.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

export function createSessions<T>(options: { store: SessionStore<T>; secure?: boolean; name?: string; maxAge?: number; now?: () => number }) {
  const { store, secure = true, now = Date.now, maxAge = 604800 } = options;
  const name = options.name ?? (secure ? "__Host-optz_session" : "optz_session");
  if (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > 31536000) throw new TypeError("Invalid session lifetime");
  if (name.startsWith("__Host-") && !secure) throw new TypeError("__Host- cookies require HTTPS");
  const cookie = (value: string, age = maxAge) => serializeCookie(name, value, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: age });
  cookie("", 0); // Validate configuration before writing any session records.
  const prefix = name + "=";
  const prefixLen = prefix.length;
  const token = (req: Request): string | undefined => {
    const header = req.headers.get("cookie");
    if (!header) return undefined;
    let start = 0;
    const len = header.length;
    while (start < len) {
      while (start < len && (header.charCodeAt(start) === 32 || header.charCodeAt(start) === 9)) start++;
      let end = header.indexOf(";", start);
      if (end === -1) end = len;
      let trimEnd = end;
      while (trimEnd > start && (header.charCodeAt(trimEnd - 1) === 32 || header.charCodeAt(trimEnd - 1) === 9)) trimEnd--;
      if (header.startsWith(prefix, start)) {
        if (trimEnd - start !== prefixLen + 64) return undefined;
        const value = header.slice(start + prefixLen, trimEnd);
        return isHex64(value) ? value : undefined;
      }
      start = end + 1;
    }
    return undefined;
  };
  return {
    async read(req: Request): Promise<Session<T> | undefined> {
      const raw = token(req);
      if (!raw) return;
      const key = await digestSyncOrAsync(raw);
      const session = await store.get(key);
      if (session && session.expiresAt > now()) return session;
      if (session) await store.delete(key);
    },
    /** Always mint a fresh identity after login/privilege changes, revoking the old cookie. */
    async create(data: T, previous?: Request) {
      const raw = hex(crypto.getRandomValues(new Uint8Array(32)));
      await store.set(await digestSyncOrAsync(raw), { data, expiresAt: now() + maxAge * 1000 });
      const old = previous && token(previous);
      if (old) await store.delete(await digestSyncOrAsync(old));
      return cookie(raw);
    },
    async destroy(req: Request) {
      const raw = token(req);
      if (raw) await store.delete(await digestSyncOrAsync(raw));
      return cookie("", 0);
    },
  };
}

/** Bounded single-process store for tests/prototypes. Use persistent shared storage in production. */
export function memorySessionStore<T>(maxEntries = 1000, now = Date.now): SessionStore<T> {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new TypeError("Invalid session capacity");
  const entries = new Map<string, Session<T>>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry && entry.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry;
    },
    set(key, value) {
      if (!entries.has(key) && entries.size >= maxEntries) {
        const t = now();
        for (const [id, entry] of entries) if (entry.expiresAt <= t) entries.delete(id);
        if (entries.size >= maxEntries) throw new Error("Session capacity exceeded");
      }
      entries.set(key, value);
    },
    delete: (key) => { entries.delete(key); },
  };
}
