// redisStore(): a CacheStore in Redis (or Valkey, or anything that speaks its protocol), shared
// by every instance that points at it. Uses Bun's built-in client, so there's nothing to install.
//
//   <prefix>e:<key>  one entry (see encodeEntry), with a PX expiry when it has a lifetime
//   <prefix>t:<tag>  a set of the keys that have that tag
import { decodeEntry, encodeEntry, MAX_STORE_TTL_MS, type CacheStore } from "./cache-store";

/** The commands redisStore needs; Bun's RedisClient has them. */
export interface RedisLike {
  send(command: string, args: (string | Uint8Array)[]): Promise<unknown>;
  getBuffer(key: string): Promise<Uint8Array | null>;
}

export interface RedisStoreOptions {
  /** Default the REDIS_URL (or VALKEY_URL) env var, else redis://localhost:6379. */
  url?: string;
  /** A client to use instead of opening one. */
  client?: RedisLike;
  /** Put in front of every key, so several apps can share a server. Default "optz:". */
  prefix?: string;
}

export function redisStore(options: RedisStoreOptions = {}): CacheStore {
  const prefix = options.prefix ?? "optz:";
  let ready: Promise<RedisLike> | undefined;
  const client = () => (ready ??= options.client
    ? Promise.resolve(options.client)
    : import("bun").then(({ RedisClient }) => new RedisClient(options.url) as unknown as RedisLike));
  const entryKey = (key: string) => prefix + "e:" + key;
  const tagKey = (tag: string) => prefix + "t:" + tag;

  return {
    async get(key) {
      const redis = await client();
      const bytes = await redis.getBuffer(entryKey(key));
      if (!bytes) return undefined;
      const entry = decodeEntry(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), key);
      return entry && { body: entry.body, storedAt: entry.storedAt, meta: entry.meta };
    },

    async set(key, entry, opts = {}) {
      const redis = await client();
      const bytes = encodeEntry(key, entry, opts);
      const ttl = String(Math.max(1, Math.round(opts.ttlMs ?? MAX_STORE_TTL_MS)));
      // Tag sets first, for the same reason as the disk store. They outlive their entries; a
      // stale member only costs a DEL of a key that's already gone.
      for (const tag of opts.tags ?? []) {
        await redis.send("SADD", [tagKey(tag), key]);
        await redis.send("PEXPIRE", [tagKey(tag), String(MAX_STORE_TTL_MS)]);
      }
      await redis.send("SET", [entryKey(key), bytes, "PX", ttl]);
    },

    async delete(keys) {
      if (!keys.length) return;
      const redis = await client();
      await redis.send("DEL", keys.map(entryKey));
    },

    async deleteTags(tags) {
      const redis = await client();
      for (const tag of tags) {
        const members = (await redis.send("SMEMBERS", [tagKey(tag)])) as string[] | null;
        if (members?.length) await redis.send("DEL", members.map(entryKey));
        await redis.send("DEL", [tagKey(tag)]);
      }
    },
  };
}
