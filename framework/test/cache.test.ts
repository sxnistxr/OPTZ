import { expect, test } from "bun:test";
import { ResponseCache } from "../src/cache";
import { bunPlatform } from "../src/server";
import { resolveConfig } from "../src/types";

const z = bunPlatform("/tmp", resolveConfig({}));

const req = (h: Record<string, string> = {}) => new Request("http://x/a", { headers: h });
const url = new URL("http://x/a");
const body = (n: number) => new Response(JSON.stringify({ n, pad: "x".repeat(600) }), { headers: { "Content-Type": "application/json" } });

test("serves fresh entries from memory, compressed, with ETag and 304", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  const produce = async () => body(++calls);
  const rc = { maxAge: 60 };
  const r1 = await c.handle(req(), "k", rc, produce);
  const r2 = await c.handle(req({ "accept-encoding": "br" }), "k", rc, produce);
  expect(calls).toBe(1);
  expect((await r1.json()).n).toBe(1);
  expect(r2.headers.get("content-encoding")).toBe("br");
  expect(r2.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=60");
  const r3 = await c.handle(req({ "if-none-match": r1.headers.get("etag")! }), "k", rc, produce);
  expect(r3.status).toBe(304);
  expect(c.stats.hits).toBe(2);
});

test("a gzip-producing cache miss serves valid identity and compressed representations", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  const text = "<!doctype html><p>" + "cached status page ".repeat(100) + "</p>";
  let calls = 0;
  const produce = async () => {
    calls++;
    return new Response(Bun.gzipSync(text), { headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" } });
  };
  for (const accept of ["gzip", "identity", "gzip"]) {
    const response = await c.handle(req({ "accept-encoding": accept }), "compressed", { maxAge: 60 }, produce);
    expect(response.headers.get("content-encoding")).toBe(accept === "gzip" ? "gzip" : null);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(new TextDecoder().decode(accept === "gzip" ? Bun.gunzipSync(bytes) : bytes)).toBe(text);
  }
  expect(calls).toBe(1);
  expect(c.stats.entries).toBe(1);
});

test("concurrent misses share one render", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  const produce = async () => {
    calls++;
    await Bun.sleep(20);
    return body(calls);
  };
  const rs = await Promise.all(Array.from({ length: 50 }, () => c.handle(req(), "k", { maxAge: 60 }, produce)));
  expect(calls).toBe(1);
  expect(rs.every((r) => r.status === 200)).toBe(true);
});

test("stale-while-revalidate: serves stale once, refreshes in the background", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  const produce = async () => body(++calls);
  const rc = { maxAge: 0.05, staleWhileRevalidate: 60 };
  await c.handle(req(), "k", rc, produce);
  await Bun.sleep(80);
  const stale = await c.handle(req(), "k", rc, produce);
  expect((await stale.json()).n).toBe(1);
  await Bun.sleep(20);
  const fresh = await c.handle(req(), "k", rc, produce);
  expect((await fresh.json()).n).toBe(2);
  expect(calls).toBe(2);
});

test("never stores errors, cookies or no-store responses", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  for (const make of [
    () => new Response("x", { status: 500 }),
    () => new Response("x", { headers: { "Set-Cookie": "a=1" } }),
    () => new Response("x", { headers: { "Cache-Control": "no-store" } }),
  ]) {
    await c.handle(req(), "k", { maxAge: 60 }, async () => (calls++, make()));
    await c.handle(req(), "k", { maxAge: 60 }, async () => (calls++, make()));
  }
  expect(calls).toBe(6);
});

test("evicts least recently used past the entry limit", async () => {
  const c = new ResponseCache(2, 1 << 20, z);
  const rc = { maxAge: 60 };
  for (const k of ["a", "b", "c"]) await c.handle(req(), k, rc, async () => body(1));
  expect(c.stats.entries).toBe(2);
  let produced = false;
  await c.handle(req(), "a", rc, async () => ((produced = true), body(2)));
  expect(produced).toBe(true);
});

test("vary headers split the key", () => {
  const rc = { maxAge: 1, vary: ["accept-language"] };
  expect(ResponseCache.key(req({ "accept-language": "en" }), url, rc)).not.toBe(ResponseCache.key(req({ "accept-language": "de" }), url, rc));
});

test("concurrent waiters independently produce uncacheable responses", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  const produce = async () => {
    calls++;
    await Bun.sleep(20);
    return new Response("missing", { status: 404 });
  };
  const rs = await Promise.all(Array.from({ length: 4 }, () => c.handle(req(), "k", { maxAge: 60 }, produce)));
  expect(calls).toBe(4);
  expect(rs.map((r) => r.status)).toEqual([404, 404, 404, 404]);
  expect(await Promise.all(rs.map((r) => r.text()))).toEqual(["missing", "missing", "missing", "missing"]);
});

test("a response's own Vary header keys the cache; Vary: Cookie is never shared", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  const echo = (header: string) => async (r: Request) =>
    new Response(JSON.stringify({ v: r.headers.get(header), pad: "x".repeat(600) }), { headers: { "Content-Type": "application/json", Vary: header } });
  const lang = echo("accept-language");
  const get = (h: Record<string, string>) => {
    const r = req(h);
    return c.handle(r, "k", { maxAge: 60 }, () => lang(r));
  };
  expect((await (await get({ "accept-language": "fr" })).json()).v).toBe("fr");
  const en = await get({ "accept-language": "en" });
  expect((await en.json()).v).toBe("en");
  expect(en.headers.get("vary")).toBe("Accept-Encoding, accept-language");
  expect(c.stats.entries).toBe(2);

  const who = echo("cookie");
  const as = (cookie: string) => {
    const r = req({ cookie });
    return c.handle(r, "w", { maxAge: 60 }, () => who(r));
  };
  expect((await (await as("u=alice")).json()).v).toBe("u=alice");
  expect((await (await as("u=bob")).json()).v).toBe("u=bob");
});

test("configured vary on Cookie is private for CDNs", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  const r = await c.handle(req({ cookie: "a=1" }), "k\ncookie:a=1", { maxAge: 60, vary: ["cookie"] }, async () => body(1));
  expect(r.headers.get("cache-control")).toBe("private, no-store");
});

test("invalidating while a render runs: its result isn't stored", async () => {
  const c = new ResponseCache(10, 1 << 20, z);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const produce = async () => {
    const n = ++calls;
    if (n === 1) await gate;
    return body(n);
  };
  const first = c.handle(req(), "k", { maxAge: 60 }, produce);
  await Bun.sleep(5);
  c.invalidate(() => true);
  release();
  expect((await (await first).json()).n).toBe(1);
  expect((await (await c.handle(req(), "k", { maxAge: 60 }, produce)).json()).n).toBe(2);
});

test("warm entries and learned variants survive unrelated invalidation and stay within their origin", async () => {
  const cache = new ResponseCache(2, 1 << 20);
  const options = { maxAge: 60 };
  let renders = 0;
  const get = (origin: string, language?: string) => {
    const url = new URL("/a", origin);
    const request = new Request(url, { headers: language === undefined ? {} : { "accept-language": language } });
    return cache.handle(request, ResponseCache.key(request, url, options), options, async () => {
      renders++;
      return Response.json({ host: url.host, language: request.headers.get("accept-language") }, { headers: { Vary: "Accept-Language" } });
    });
  };
  expect(await (await get("https://a.test")).json()).toEqual({ host: "a.test", language: null });
  expect(await (await get("https://b.test", "en")).json()).toEqual({ host: "b.test", language: "en" });
  cache.invalidate((key) => key === "/other");
  expect(await (await get("https://b.test", "en")).json()).toEqual({ host: "b.test", language: "en" });
  expect(renders).toBe(2);
  expect(await (await get("https://a.test", "")).json()).toEqual({ host: "a.test", language: "" });
  expect(renders).toBe(3);
  expect(cache.stats.entries).toBe(2);
  cache.clear();
  expect(cache.stats.entries).toBe(0);
  expect(cache.stats.bytes).toBe(0);
});

test("a response above the cache budget still streams every byte to the caller", async () => {
  const cache = new ResponseCache(10, 1024);
  const chunk = new Uint8Array(128).fill(65);
  const produce = async () => {
    let remaining = 8;
    return new Response(new ReadableStream({
      pull(controller) {
        if (remaining-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
    }));
  };
  const response = await cache.handle(req(), "/a", { maxAge: 60 }, produce);
  expect(await response.text()).toBe("A".repeat(1024));
  expect(cache.stats.entries).toBe(0);
});
