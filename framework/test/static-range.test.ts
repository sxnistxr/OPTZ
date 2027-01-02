// Large public files stay on disk, and static files answer Range requests (video seeking,
// resumed downloads).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStatic, MEMORY_FILE_LIMIT } from "../src/server";
import { parseRange, send, type StaticEntry } from "../src/static";

const dir = mkdtempSync(join(tmpdir(), "optz-range-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const big = new Uint8Array(MEMORY_FILE_LIMIT + 4096).map((_, i) => i % 251);
writeFileSync(join(dir, "clip.mp4"), big);
writeFileSync(join(dir, "small.txt"), "0123456789");
writeFileSync(join(dir, "app.js"), "x".repeat(MEMORY_FILE_LIMIT + 10));
writeFileSync(join(dir, "app.js.br"), "compressed");
const files = loadStatic(dir);
const get = (entry: StaticEntry, headers: Record<string, string> = {}, method = "GET") => send(entry, new Request("http://site.test/x", { method, headers }));

test.each([
  ["bytes=0-4", 10, [0, 4]],
  ["bytes=5-", 10, [5, 9]],
  ["bytes=-3", 10, [7, 9]],
  ["bytes=-30", 10, [0, 9]],
  ["bytes=8-100", 10, [8, 9]],
  ["bytes=10-", 10, "unsatisfiable"],
  ["bytes=-0", 10, "unsatisfiable"],
  ["bytes=4-2", 10, null],
  ["bytes=0-1,4-5", 10, null],
  ["items=0-1", 10, null],
  ["bytes=-", 10, null],
] as const)("parseRange(%s, %d)", (header, size, expected) => {
  expect(parseRange(header, size)).toEqual(expected as never);
});

test("large files without compressed copies are served from disk, the rest from memory", async () => {
  const clip = files.get("/clip.mp4")!;
  expect(clip.file).toBeDefined();
  expect(clip.body.byteLength).toBe(0);
  expect(files.get("/small.txt")!.file).toBeUndefined();
  // A big text file with a .br copy stays in memory so it can be sent compressed.
  expect(files.get("/app.js")!.file).toBeUndefined();
  for (let i = 0; i < 2; i++) {
    const res = get(clip);
    expect([res.status, res.headers.get("accept-ranges"), res.headers.get("content-type")]).toEqual([200, "bytes", "video/mp4"]);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(big);
  }
});

test("ranges of files on disk", async () => {
  const clip = files.get("/clip.mp4")!;
  const res = get(clip, { range: "bytes=1000-1999" });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe(`bytes 1000-1999/${big.length}`);
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(big.slice(1000, 2000));
  const tail = get(clip, { range: "bytes=-10" });
  expect(new Uint8Array(await tail.arrayBuffer())).toEqual(big.slice(-10));
  const head = get(clip, { range: "bytes=0-99" }, "HEAD");
  expect([head.status, head.headers.get("content-length"), await head.text()]).toEqual([206, "100", ""]);
});

test("ranges of files in memory, If-Range and unsatisfiable ranges", async () => {
  const small = files.get("/small.txt")!;
  const part = get(small, { range: "bytes=2-5" });
  expect([part.status, await part.text(), part.headers.get("content-range")]).toEqual([206, "2345", "bytes 2-5/10"]);
  const stale = get(small, { range: "bytes=2-5", "if-range": '"old"' });
  expect([stale.status, await stale.text()]).toEqual([200, "0123456789"]);
  const fresh = get(small, { range: "bytes=2-5", "if-range": small.etag });
  expect(fresh.status).toBe(206);
  const bad = get(small, { range: "bytes=50-" });
  expect([bad.status, bad.headers.get("content-range")]).toEqual([416, "bytes */10"]);
  const ignored = get(small, { range: "bytes=0-1,3-4" });
  expect([ignored.status, await ignored.text()]).toEqual([200, "0123456789"]);
});

test("a compressed representation is sent whole: ranges only apply to the identity bytes", async () => {
  const js = files.get("/app.js")!;
  const res = get(js, { range: "bytes=0-9", "accept-encoding": "br" });
  expect([res.status, res.headers.get("content-encoding"), await res.text()]).toEqual([200, "br", "compressed"]);
  const identity = get(js, { range: "bytes=0-9", "accept-encoding": "identity" });
  expect([identity.status, await identity.text()]).toEqual([206, "xxxxxxxxxx"]);
});

test("ETag on disk-backed files changes with the file", () => {
  const clip = files.get("/clip.mp4")!;
  writeFileSync(join(dir, "clip.mp4"), new Uint8Array(big.length + 1));
  expect(loadStatic(dir).get("/clip.mp4")!.etag).not.toBe(clip.etag);
});
