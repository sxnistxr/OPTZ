import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { precompress } from "../src/build";

const root = mkdtempSync(join(tmpdir(), "optz-precompress-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const big = (label: string) => `<p>${label}</p>`.repeat(200);
function write(dir: string, files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}
const decoded = (dir: string, name: string) => ({
  br: brotliDecompressSync(readFileSync(join(dir, `${name}.br`))).toString(),
  gz: gunzipSync(readFileSync(join(dir, `${name}.gz`))).toString(),
});

test("unchanged files reuse the previous build's copies, changed and new files are compressed", async () => {
  const first = join(root, "first");
  write(first, { "index.html": big("home"), "assets/app.js": big("app"), "about/index.html": big("about"), "tiny.css": "a{}" });
  expect(await precompress(first)).toEqual({ compressed: 3, reused: 0 });
  expect(existsSync(join(first, "tiny.css.br"))).toBe(false);

  const second = join(root, "second");
  write(second, { "index.html": big("home"), "assets/app.js": big("app v2"), "about/index.html": big("about"), "new.svg": big("svg"), "tiny.css": "a{}" });
  // Mark the old copies so a reuse is visible: a reused file carries the old bytes exactly.
  const before = readFileSync(join(first, "index.html.br"));
  expect(await precompress(second, first)).toEqual({ compressed: 2, reused: 2 });
  expect(readFileSync(join(second, "index.html.br")).equals(before)).toBe(true);
  for (const [name, label] of [["index.html", "home"], ["assets/app.js", "app v2"], ["about/index.html", "about"], ["new.svg", "svg"]]) {
    expect(decoded(second, name)).toEqual({ br: big(label), gz: big(label) });
  }
});

test("a previous file with a missing compressed copy is compressed again", async () => {
  const prev = join(root, "prev-missing");
  write(prev, { "index.html": big("x") });
  await precompress(prev);
  rmSync(join(prev, "index.html.gz"));
  const next = join(root, "next-missing");
  write(next, { "index.html": big("x") });
  expect(await precompress(next, prev)).toEqual({ compressed: 1, reused: 0 });
  expect(decoded(next, "index.html")).toEqual({ br: big("x"), gz: big("x") });
});

test("without a previous build every file is compressed", async () => {
  const dir = join(root, "fresh");
  write(dir, { "a.html": big("a"), "b.json": JSON.stringify({ v: big("b") }) });
  expect(await precompress(dir, join(root, "does-not-exist"))).toEqual({ compressed: 2, reused: 0 });
  expect(statSync(join(dir, "a.html.br")).size).toBeGreaterThan(0);
});
