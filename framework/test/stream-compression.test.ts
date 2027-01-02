import { expect, test } from "bun:test";
import React, { Suspense } from "react";
import { brotliDecompressSync, constants as zc, gunzipSync } from "node:zlib";
import { createApp } from "../src/handler";
import { compilePattern } from "../src/match";
import type { Manifest, ManifestRoute } from "../src/manifest";
import { compressStream } from "../src/server";
import { resolveConfig } from "../src/types";

const manifest = (routes: ManifestRoute[]): Manifest => ({
  version: 3, builtAt: 0, mode: "islands", entry: "/entry.js", css: [], routes,
  islands: {}, rootLayouts: [], redirects: {}, slots: [], intercepts: [], actions: {}, fonts: [], apiStatic: {},
});
const route: ManifestRoute = {
  pattern: "/live", segments: compilePattern("/live"), file: "page.tsx", kind: "page", render: "dynamic",
  hasLoader: false, layouts: [], preload: [],
};

let release = () => {};
async function Slow() {
  await new Promise<void>((resolve) => { release = resolve; });
  return React.createElement("p", null, "late ".repeat(200));
}
const Page = () => React.createElement("main", null, "early ".repeat(200), React.createElement(Suspense, { fallback: React.createElement("i", null, "loading") }, React.createElement(Slow)));

async function app(features: Record<string, boolean> = {}) {
  return createApp({
    manifest: manifest([route]),
    config: resolveConfig({ features: { dynamic: true, streaming: true, dynamicCompression: true, ...features } }),
    files: new Map(),
    platform: { load: async () => ({ default: Page }), compressStream },
  });
}

const decode = (coding: string | null, bytes: Uint8Array) =>
  new TextDecoder().decode(coding === "br" ? brotliDecompressSync(bytes) : coding === "gzip" ? gunzipSync(bytes) : bytes);

test.each([
  ["br, gzip", "br"],
  ["gzip", "gzip"],
  ["br;q=0.2, gzip;q=0.8", "gzip"],
  ["identity", null],
  [null, null],
  ["br;q=0, gzip;q=0, identity;q=0", null],
] as const)("streamed pages negotiate %s", async (accept, coding) => {
  const a = await app();
  const headers: Record<string, string> = accept === null ? {} : { "Accept-Encoding": accept };
  const res = await a.fetch(new Request("https://site.test/live", { headers }));
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBe(coding);
  expect(res.headers.get("vary")).toContain("Accept-Encoding");
  expect(res.headers.has("content-length")).toBe(false);
  release();
  const html = decode(coding, new Uint8Array(await res.arrayBuffer()));
  expect(html).toContain("early early");
  expect(html).toContain("late late");
});

test("compressed streams still deliver the shell before slow sections resolve", async () => {
  const a = await app();
  const res = await a.fetch(new Request("https://site.test/live", { headers: { "Accept-Encoding": "br" } }));
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  // The shell (with the Suspense fallback) arrives while Slow is still pending, which only
  // happens if compression flushes per chunk. Decode what has arrived so far.
  const soFar = () => brotliDecompressSync(Buffer.concat(parts), { finishFlush: zc.BROTLI_OPERATION_FLUSH }).toString();
  while (!soFar().includes("loading")) {
    const next = await reader.read();
    expect(next.done).toBe(false);
    parts.push(next.value!);
  }
  expect(soFar()).toContain("early early");
  expect(soFar()).not.toContain("late late");
  release();
  for (;;) { const next = await reader.read(); if (next.done) break; parts.push(next.value); }
  expect(decode("br", Buffer.concat(parts))).toContain("late late");
});

test("dynamicCompression: false leaves streamed pages uncompressed", async () => {
  const a = await app({ dynamicCompression: false });
  const res = await a.fetch(new Request("https://site.test/live", { headers: { "Accept-Encoding": "br" } }));
  expect(res.headers.has("content-encoding")).toBe(false);
  release();
  expect(await res.text()).toContain("late late");
});

test("HEAD requests to streamed pages are not wrapped in a compressor", async () => {
  const a = await app();
  const res = await a.fetch(new Request("https://site.test/live", { method: "HEAD", headers: { "Accept-Encoding": "br" } }));
  release();
  expect(res.headers.has("content-encoding")).toBe(false);
});

test("compressStream round-trips and cancels its source", async () => {
  let cancelled = false;
  const enc = new TextEncoder();
  const src = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(enc.encode("x".repeat(1000))); }, cancel() { cancelled = true; } });
  const out = compressStream(src, "gzip").getReader();
  const first = await out.read();
  expect(first.done).toBe(false);
  await out.cancel();
  expect(cancelled).toBe(true);
});
