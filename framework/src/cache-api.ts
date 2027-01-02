// optz/cache: stores that keep ISR pages and cached responses across restarts and instances.
//
//   import { diskStore } from "optz/cache";
//   export default defineConfig({ cache: { store: diskStore() } });
export { memoryStore, type CacheStore, type CacheSetOptions, type StoredEntry, type MemoryStoreOptions } from "./cache-store";
export { diskStore, type DiskStoreOptions } from "./cache-disk";
export { redisStore, type RedisLike, type RedisStoreOptions } from "./cache-redis";
