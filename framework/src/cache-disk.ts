// diskStore(): a CacheStore in a directory, shared by every process on the host that points at
// it. One file per entry, written to a temporary name and renamed into place, so a reader sees
// a whole entry or none. Tags are empty marker files, so deleteTags() needs no shared index.
//
//   <dir>/entries/ab/ab12...   one entry (see encodeEntry)
//   <dir>/tags/cd34.../ab12... "this entry has that tag"
import { decodeEntry, encodeEntry, type CacheStore } from "./cache-store";

export interface DiskStoreOptions {
  /** Default `.optz/cache/data`, relative to the working directory. */
  dir?: string;
  /** Total size the entries may reach before the oldest are removed. Default 256 MB. */
  maxBytes?: number;
}

type Fs = typeof import("node:fs/promises");
type Path = typeof import("node:path");

export function diskStore(options: DiskStoreOptions = {}): CacheStore {
  const maxBytes = options.maxBytes ?? 256 << 20;
  let ready: Promise<{ fs: Fs; path: Path; root: string }> | undefined;
  // Loaded on first use, so importing optz/cache doesn't pull node:fs into an edge bundle.
  const load = () => (ready ??= (async () => {
    const [fs, path] = await Promise.all([import("node:fs/promises"), import("node:path")]);
    return { fs, path, root: path.resolve(options.dir ?? ".optz/cache/data") };
  })());

  const hash = async (text: string) => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const entryFile = (path: Path, root: string, h: string) => path.join(root, "entries", h.slice(0, 2), h);
  const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

  // Size housekeeping: after roughly a tenth of the budget has been written, total the entries
  // and remove the oldest (by modification time) until the rest fit in 90% of it.
  let written = maxBytes;
  let sweeping: Promise<void> | undefined;
  const sweep = async () => {
    const { fs, path, root } = await load();
    const files: { file: string; size: number; mtime: number }[] = [];
    let total = 0;
    const base = path.join(root, "entries");
    for (const dir of await fs.readdir(base).catch(() => [] as string[])) {
      for (const name of await fs.readdir(path.join(base, dir)).catch(() => [] as string[])) {
        if (name.startsWith(".")) continue;
        const file = path.join(base, dir, name);
        const stat = await fs.stat(file).catch(() => undefined);
        if (!stat) continue;
        files.push({ file, size: stat.size, mtime: stat.mtimeMs });
        total += stat.size;
      }
    }
    if (total <= maxBytes) return;
    files.sort((a, b) => a.mtime - b.mtime);
    for (const { file, size } of files) {
      if (total <= maxBytes * 0.9) break;
      await fs.unlink(file).catch(() => {});
      total -= size;
    }
  };

  return {
    async get(key) {
      const { fs, path, root } = await load();
      const file = entryFile(path, root, await hash(key));
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await fs.readFile(file));
      } catch (e) {
        if (missing(e)) return undefined;
        throw e;
      }
      const entry = decodeEntry(bytes, key);
      if (!entry) {
        // Expired, damaged or (vanishingly unlikely) another key's: not worth keeping.
        await fs.unlink(file).catch(() => {});
        return undefined;
      }
      return { body: entry.body, storedAt: entry.storedAt, meta: entry.meta };
    },

    async set(key, entry, opts = {}) {
      const { fs, path, root } = await load();
      const h = await hash(key);
      const file = entryFile(path, root, h);
      const bytes = encodeEntry(key, entry, opts);
      if (bytes.length > maxBytes / 4) return;
      // Tag markers first: a concurrent deleteTags() that runs before the entry lands still
      // finds the marker for the next one.
      for (const tag of opts.tags ?? []) {
        const dir = path.join(root, "tags", await hash(tag));
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, h), "");
      }
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temp = path.join(path.dirname(file), `.${h}.${process.pid}.${Math.random().toString(36).slice(2)}`);
      await fs.writeFile(temp, bytes);
      try {
        await fs.rename(temp, file);
      } catch (e) {
        await fs.unlink(temp).catch(() => {});
        throw e;
      }
      written += bytes.length;
      if (written > maxBytes / 10 && !sweeping) {
        written = 0;
        sweeping = sweep().catch((e) => console.error("optz: cache store cleanup failed:", e)).finally(() => (sweeping = undefined));
      }
    },

    async delete(keys) {
      const { fs, path, root } = await load();
      await Promise.all(keys.map(async (key) => fs.unlink(entryFile(path, root, await hash(key))).catch((e) => {
        if (!missing(e)) throw e;
      })));
    },

    async deleteTags(tags) {
      const { fs, path, root } = await load();
      for (const tag of tags) {
        const dir = path.join(root, "tags", await hash(tag));
        const names = await fs.readdir(dir).catch((e) => {
          if (missing(e)) return [] as string[];
          throw e;
        });
        await Promise.all(names.map((h) => fs.unlink(entryFile(path, root, h)).catch(() => {})));
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
