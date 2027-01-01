import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../src/build";
import { ResponseCache } from "../src/cache";
import { diskStore } from "../src/cache-disk";
import { redisStore } from "../src/cache-redis";
import { changeTags, decodeEntry, encodeEntry, memoryStore, pathTags, type CacheStore } from "../src/cache-store";
import { createApp } from "../src/handler";
import type { Manifest } from "../src/manifest";
import { bunPlatform, loadStatic } from "../src/server";
import { resolveConfig } from "../src/types";

const temp = join(import.meta.dir, "../.tmp");
mkdirSync(temp, { recursive: true });
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("path tags cover the path and each enclosing directory; changes map onto them", () => {
  expect(pathTags("/")).toEqual(["p:/"]);
  expect(pathTags("/blog/2026/post")).toEqual(["p:/blog/2026/post", "d:/", "d:/blog/", "d:/blog/2026/"]);
  expect(changeTags({ paths: [{ path: "/blog", prefix: true }, { path: "/about" }], tags: ["posts"] })).toEqual(["p:/blog", "d:/blog/", "p:/about", "t:posts"]);
  expect(changeTags({ paths: [{ path: "/", prefix: true }], tags: [] })).toEqual(["p:/", "d:/"]);
});

test("entries encode to bytes and refuse the wrong key, damage and expiry", () => {
  const encoded = encodeEntry("k", { body: bytes("hello"), storedAt: 5, meta: { a: 1 } }, { ttlMs: 1000, tags: ["x"] }, 10_000);
  expect(decodeEntry(encoded, "k", 10_500)).toEqual({ body: bytes("hello"), storedAt: 5, meta: { a: 1 }, expiresAt: 11_000, tags: ["x"] });
  expect(decodeEntry(encoded, "other", 10_500)).toBeUndefined();
  expect(decodeEntry(encoded, "k", 11_000)).toBeUndefined();
  expect(decodeEntry(encoded.slice(0, 12), "k")).toBeUndefined();
  expect(decodeEntry(bytes("not an entry"), "k")).toBeUndefined();
});

// The same behaviour from every store.
function storeContract(name: string, make: () => CacheStore | Promise<CacheStore>) {
  describe(name, () => {
    let store: CacheStore;
    beforeAll(async () => {
      store = await make();
    });

    test("set, get, overwrite and delete", async () => {
      expect(await store.get("a")).toBeUndefined();
      await store.set("a", { body: bytes("one"), storedAt: 1, meta: { kind: "x" } });
      const got = await store.get("a");
      expect(text(got!.body)).toBe("one");
      expect(got!.storedAt).toBe(1);
      expect(got!.meta).toEqual({ kind: "x" });
      await store.set("a", { body: bytes("two"), storedAt: 2 });
      expect(text((await store.get("a"))!.body)).toBe("two");
      await store.delete(["a", "never-set"]);
      expect(await store.get("a")).toBeUndefined();
    });

    test("keys with any characters stay apart", async () => {
      const keys = ["/a?b=1", "/a?b=2", "x\0GET\0https://site.test/a", "../../etc/passwd", "ключ"];
      for (const key of keys) await store.set(key, { body: bytes(key), storedAt: 1 });
      for (const key of keys) expect(text((await store.get(key))!.body)).toBe(key);
      await store.delete(keys);
    });

    test("entries expire after their lifetime", async () => {
      await store.set("short", { body: bytes("x"), storedAt: 1 }, { ttlMs: 50 });
      expect(await store.get("short")).toBeDefined();
      await Bun.sleep(80);
      expect(await store.get("short")).toBeUndefined();
    });

    test("deleteTags drops every entry with the tag and nothing else", async () => {
      await store.set("p1", { body: bytes("1"), storedAt: 1 }, { tags: ["d:/blog/", "t:posts"] });
      await store.set("p2", { body: bytes("2"), storedAt: 1 }, { tags: ["d:/blog/"] });
      await store.set("p3", { body: bytes("3"), storedAt: 1 }, { tags: ["t:posts"] });
      await store.set("p4", { body: bytes("4"), storedAt: 1 }, { tags: ["p:/about"] });
      await store.deleteTags(["d:/blog/"]);
      expect(await store.get("p1")).toBeUndefined();
      expect(await store.get("p2")).toBeUndefined();
      expect(await store.get("p3")).toBeDefined();
      await store.deleteTags(["t:posts", "t:unused"]);
      expect(await store.get("p3")).toBeUndefined();
      expect(text((await store.get("p4"))!.body)).toBe("4");
      await store.delete(["p4"]);
    });

    test("binary bodies come back byte for byte", async () => {
      const body = new Uint8Array(70_000).map((_, i) => (i * 31) & 255);
      await store.set("bin", { body, storedAt: 1 });
      expect((await store.get("bin"))!.body).toEqual(body);
      await store.delete(["bin"]);
    });
  });
}

storeContract("memoryStore", () => memoryStore());

const diskDir = mkdtempSync(join(temp, "disk-store-"));
afterAll(() => rmSync(diskDir, { recursive: true, force: true }));
storeContract("diskStore", () => diskStore({ dir: diskDir }));

// Runs where a Redis server is available: OPTZ_TEST_REDIS_URL=redis://127.0.0.1:6379 bun test
const redisUrl = process.env.OPTZ_TEST_REDIS_URL;
if (redisUrl) storeContract("redisStore", () => redisStore({ url: redisUrl, prefix: `optz-test-${process.pid}:` }));
else test.todo("redisStore (set OPTZ_TEST_REDIS_URL to run it)");

test("memoryStore keeps within its byte budget, oldest first", async () => {
  const store = memoryStore({ maxBytes: 10 });
  await store.set("a", { body: bytes("aaaa"), storedAt: 1 });
  await store.set("b", { body: bytes("bbbb"), storedAt: 1 });
  await store.set("c", { body: bytes("cccc"), storedAt: 1 });
  expect(await store.get("a")).toBeUndefined();
  expect(await store.get("b")).toBeDefined();
  expect(await store.get("c")).toBeDefined();
});

test("diskStore writes whole files only and trims itself to its size budget", async () => {
  const dir = mkdtempSync(join(temp, "disk-budget-"));
  try {
    const store = diskStore({ dir, maxBytes: 200_000 });
    for (let i = 0; i < 30; i++) {
      await store.set("k" + i, { body: new Uint8Array(20_000), storedAt: i });
      await Bun.sleep(2);
    }
    await Bun.sleep(100);
    let total = 0;
    let temporary = 0;
    for (const sub of readdirSync(join(dir, "entries"))) {
      for (const name of readdirSync(join(dir, "entries", sub))) {
        if (name.startsWith(".")) temporary++;
        else total += Bun.file(join(dir, "entries", sub, name)).size;
      }
    }
    expect(temporary).toBe(0);
    expect(total).toBeLessThanOrEqual(200_000 + 20_200);
    // The newest survive.
    expect(await store.get("k29")).toBeDefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the response cache, backed by a store ---------------------------------------------------

const z = bunPlatform("/tmp", resolveConfig({}));
const req = (h: Record<string, string> = {}) => new Request("http://x/a", { headers: h });
const json = (n: number, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ n, pad: "x".repeat(600) }), { headers: { "Content-Type": "application/json", "X-Kept": "yes", ...extra } });
const persisted = (store: CacheStore) => new ResponseCache(10, 1 << 20, z, { store, namespace: "rc:1:", tags: (key, rc) => [...pathTags(key.split("?")[0]), ...(rc.tags ?? []).map((t) => "t:" + t)] });

test("a fresh response cache serves what another one stored, headers and all", async () => {
  const store = memoryStore();
  let calls = 0;
  const produce = async () => json(++calls);
  const first = persisted(store);
  await first.handle(req(), "/a", { maxAge: 60 }, produce);
  await first.flush();
  const second = persisted(store);
  const r = await second.handle(req({ "accept-encoding": "br" }), "/a", { maxAge: 60 }, produce);
  expect(calls).toBe(1);
  expect(r.headers.get("content-encoding")).toBe("br");
  expect(r.headers.get("x-kept")).toBe("yes");
  expect(r.headers.get("vary")).toBe("Accept-Encoding");
  const again = await second.handle(req(), "/a", { maxAge: 60 }, produce);
  expect((await again.json()).n).toBe(1);
  expect(second.stats.hits).toBe(1); // the second request came from memory
});

test("the store is skipped once an entry is past its stale window, and refreshes render", async () => {
  const store = memoryStore();
  let calls = 0;
  const produce = async () => json(++calls);
  const rc = { maxAge: 0.05, staleWhileRevalidate: 0.2 };
  const first = persisted(store);
  await first.handle(req(), "/a", rc, produce);
  await first.flush();
  await Bun.sleep(80);
  // Stale but within its window: served from the store, then refreshed in the background.
  const second = persisted(store);
  expect((await (await second.handle(req(), "/a", rc, produce)).json()).n).toBe(1);
  expect((await (await second.handle(req(), "/a", rc, produce)).json()).n).toBe(1);
  await Bun.sleep(20);
  expect(calls).toBe(2);
  await Bun.sleep(300);
  // Past the window, a new process renders instead.
  const third = persisted(store);
  await third.handle(req(), "/a", rc, produce);
  expect(calls).toBe(3);
});

test("responses keyed by a Vary header the route didn't declare stay in memory", async () => {
  const store = memoryStore();
  let calls = 0;
  const first = persisted(store);
  await first.handle(req({ "accept-language": "fr" }), "/a", { maxAge: 60 }, async () => json(++calls, { Vary: "Accept-Language" }));
  await first.flush();
  const second = persisted(store);
  await second.handle(req({ "accept-language": "de" }), "/a", { maxAge: 60 }, async () => json(++calls, { Vary: "Accept-Language" }));
  expect(calls).toBe(2);
});

test("a render that an invalidation overtook isn't stored", async () => {
  const store = memoryStore();
  const cache = persisted(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const pending = cache.handle(req(), "/a", { maxAge: 60 }, async () => {
    await gate;
    return json(1);
  });
  await Bun.sleep(5);
  cache.invalidate(() => true);
  release();
  await pending;
  await cache.flush();
  expect(await persisted(store).handle(req(), "/a", { maxAge: 60 }, async () => json(2)).then((r) => r.json())).toMatchObject({ n: 2 });
});

// ---- ISR and cached pages across restarts, end to end ---------------------------------------

describe("an app with a store", () => {
  const root = mkdtempSync(join(temp, "cache-store-app-"));
  const serverApi = JSON.stringify(join(import.meta.dir, "../src/server-api.ts"));
  const config = resolveConfig({ features: { images: false, mcp: false } });
  let manifest: Manifest;
  const counter = () => ((globalThis as { __cacheStoreRenders?: Record<string, number> }).__cacheStoreRenders ??= {});

  beforeAll(async () => {
    mkdirSync(join(root, "app/routes/blog"), { recursive: true });
    mkdirSync(join(root, "app/api"), { recursive: true });
    const page = (name: string, extra: string) => `${extra}
const renders = (globalThis.__cacheStoreRenders ??= {});
export const loader = () => ({ n: (renders[${JSON.stringify(name)}] = (renders[${JSON.stringify(name)}] ?? 0) + 1) });
export default function Page({ data }) { return <p>${name} render {String(data.n)}</p>; }
`;
    writeFileSync(join(root, "app/routes/index.tsx"), page("home", ""));
    writeFileSync(join(root, "app/routes/blog/post.tsx"), page("post", `export const revalidate = 3600; export const tags = ["posts"];`));
    writeFileSync(join(root, "app/routes/live.tsx"), page("live", `export const config = { render: "dynamic" }; export const cache = { maxAge: 60, tags: ["posts"] };`));
    writeFileSync(join(root, "app/api/revalidate.ts"), `import { revalidatePath, revalidateTag } from ${serverApi};
export async function POST({ request }) { const b = await request.json(); if (b.tag) revalidateTag(b.tag); if (b.path) revalidatePath(b.path, b.type); return Response.json({ ok: true }); }`);
    manifest = await build({ root, config });
  }, 60_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const start = (store: CacheStore | undefined, m: Manifest = manifest) =>
    createApp({ manifest: m, config: { ...config, cache: { ...config.cache, store } }, files: loadStatic(join(root, "dist/static")), platform: bunPlatform(root, config) });
  const renderOf = async (app: Awaited<ReturnType<typeof start>>, path: string) => {
    const html = await (await app.fetch(new Request("https://site.test" + path))).text();
    return Number(html.replace(/<!-- -->/g, "").match(/render (\d+)/)![1]);
  };
  const revalidate = (app: Awaited<ReturnType<typeof start>>, body: object) =>
    app.fetch(new Request("https://site.test/api/revalidate", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }));
  const settle = () => Bun.sleep(150);

  test("a regenerated page outlives a restart, with its navigation data", async () => {
    const store = memoryStore();
    const one = await start(store);
    const built = await renderOf(one, "/blog/post");
    await revalidate(one, { tag: "posts" });
    await renderOf(one, "/blog/post"); // the stale copy; regenerates in the background
    await settle();
    const regenerated = await renderOf(one, "/blog/post");
    expect(regenerated).toBeGreaterThan(built);

    const before = counter().post;
    const two = await start(store);
    expect(await renderOf(two, "/blog/post")).toBe(regenerated);
    const data = await (await two.fetch(new Request("https://site.test/_optz/data/blog/post.json"))).json();
    expect(JSON.stringify(data)).toContain(`"n":${regenerated}`);
    expect(counter().post).toBe(before); // nothing rendered to get there
    await settle();
    expect(counter().post).toBe(before);

    // Without a store, a restart is back to the build's copy.
    expect(await renderOf(await start(undefined), "/blog/post")).toBe(built);
  });

  test("revalidation reaches the store, so the next process doesn't restore the old render", async () => {
    const store = memoryStore();
    const one = await start(store);
    await revalidate(one, { path: "/blog/post" });
    await renderOf(one, "/blog/post");
    await settle();
    const regenerated = await renderOf(one, "/blog/post");
    expect(await store.get("isr:/blog/post")).toBeDefined();

    const two = await start(store);
    await revalidate(two, { path: "/blog", type: "layout" });
    await settle();
    expect(await store.get("isr:/blog/post")).toBeUndefined();
    const three = await start(store);
    expect(await renderOf(three, "/blog/post")).not.toBe(regenerated);
  });

  test("a render stored by another build is ignored", async () => {
    const store = memoryStore();
    const one = await start(store, { ...manifest, builtAt: manifest.builtAt - 1000 });
    await revalidate(one, { tag: "posts" });
    await renderOf(one, "/blog/post");
    await settle();
    const other = await renderOf(one, "/blog/post");
    const two = await start(store);
    expect(await renderOf(two, "/blog/post")).not.toBe(other);
  });

  test("cached dynamic pages are shared through the store and dropped by their tags", async () => {
    const store = memoryStore();
    const one = await start(store);
    const first = await renderOf(one, "/live");
    await Bun.sleep(20);
    const before = counter().live;
    const two = await start(store);
    expect(await renderOf(two, "/live")).toBe(first);
    expect(counter().live).toBe(before);

    await revalidate(two, { tag: "posts" });
    await settle();
    const three = await start(store);
    expect(await renderOf(three, "/live")).toBeGreaterThan(first);
  });

  test("a failing store is logged and the app carries on from memory", async () => {
    const broken: CacheStore = {
      get: async () => { throw new Error("down"); },
      set: async () => { throw new Error("down"); },
      delete: async () => { throw new Error("down"); },
      deleteTags: async () => { throw new Error("down"); },
    };
    const errors: unknown[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const app = await start(broken);
      expect((await app.fetch(new Request("https://site.test/blog/post"))).status).toBe(200);
      expect((await app.fetch(new Request("https://site.test/live"))).status).toBe(200);
      await revalidate(app, { tag: "posts" });
      await settle();
      expect((await app.fetch(new Request("https://site.test/blog/post"))).status).toBe(200);
      await settle();
    } finally {
      console.error = log;
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(existsSync(root)).toBe(true);
  });
});
