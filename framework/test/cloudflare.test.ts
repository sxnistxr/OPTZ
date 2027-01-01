import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../src/build";
import { ASSET_HEADERS, buildCloudflare, projectName } from "../src/cloudflare";
import type { Manifest } from "../src/manifest";
import { resolveConfig } from "../src/types";

const temp = join(import.meta.dir, "../.tmp");
mkdirSync(temp, { recursive: true });
const root = mkdtempSync(join(temp, "cloudflare-"));
const config = resolveConfig({ site: { url: "https://docs.example.com" }, features: { images: false, mcp: false } });
let manifest: Manifest;
let out: string;

beforeAll(async () => {
  mkdirSync(join(root, "app/routes"), { recursive: true });
  mkdirSync(join(root, "app/components"), { recursive: true });
  writeFileSync(join(root, "app/components/Counter.island.tsx"), `import { useState } from "react";
export default function Counter() { const [n, set] = useState(0); return <button onClick={() => set(n + 1)}>{n}</button>; }`);
  writeFileSync(join(root, "app/routes/index.tsx"), `import Counter from "../components/Counter.island";
export default function Home() { return <main><h1>Pages home</h1><Counter /></main>; }`);
  writeFileSync(join(root, "app/scheduled.ts"), `export default async function scheduled() {}`);
  manifest = await build({ root, config });
  out = await buildCloudflare({ root, config, manifest });
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("writes a Pages project: worker, assets, routes, headers and wrangler.toml", () => {
  expect(out).toBe(join(root, "dist/cloudflare"));
  const pub = join(out, "public");
  expect(existsSync(join(pub, "_worker.js"))).toBe(true);
  expect(JSON.parse(readFileSync(join(pub, "_routes.json"), "utf8"))).toEqual({ version: 1, include: ["/*"], exclude: ["/assets/*"] });
  expect(readFileSync(join(pub, "_headers"), "utf8")).toBe(ASSET_HEADERS);
  const toml = readFileSync(join(out, "wrangler.toml"), "utf8");
  expect(toml).toContain('name = "docs-example-com"');
  expect(toml).toContain('pages_build_output_dir = "public"');
  expect(toml).toContain('compatibility_flags = ["nodejs_als"]');
  // Nothing but the Pages files and the assets goes in public/.
  expect(readdirSync(pub).sort()).toEqual(["_headers", "_routes.json", "_worker.js", "assets"]);
});

test("the assets are copied without their compressed twins and left out of the worker", () => {
  const built = readdirSync(join(root, "dist/static/assets"));
  const copied = readdirSync(join(out, "public/assets"));
  expect(copied.length).toBeGreaterThan(0);
  expect(copied.some((f) => /\.(br|gz)$/.test(f))).toBe(false);
  expect(copied.sort()).toEqual(built.filter((f) => !/\.(br|gz)$/.test(f)).sort());
  const worker = readFileSync(join(out, "public/_worker.js"), "utf8");
  // Embedded files are [url, base64] pairs; asset names still appear in the manifest's script tags.
  const embedded = (url: string) => worker.includes(`[${JSON.stringify(url)},"`);
  for (const file of copied) expect(embedded(`/assets/${file}`)).toBe(false);
  expect(embedded("/index.html")).toBe(true);
});

test("the worker answers like the edge target", async () => {
  const mod = await import(join(out, "public/_worker.js"));
  const res: Response = await mod.default.fetch(new Request("https://docs.example.com/"), {}, { waitUntil() {} });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("Pages home");
  const missing: Response = await mod.default.fetch(new Request("https://docs.example.com/nope"), {}, { waitUntil() {} });
  expect(missing.status).toBe(404);
});

test("project names come from the site's host", () => {
  expect(projectName(resolveConfig({}))).toBe("optz-app");
  expect(projectName(resolveConfig({ site: { url: "https://My.Site.dev/base" } }))).toBe("my-site-dev");
});

test("built social images move to the CDN when the app sends them all the same headers", async () => {
  const og = join(root, "dist/static/_optz/og");
  mkdirSync(join(og, "docs"), { recursive: true });
  writeFileSync(join(og, "index.png"), new Uint8Array([137, 80, 78, 71, 1]));
  writeFileSync(join(og, "docs/a.png"), new Uint8Array([137, 80, 78, 71, 2]));
  const dir = await buildCloudflare({ root, config, manifest, outDir: join(root, "dist/cf-og") });
  const pub = join(dir, "public");
  expect(JSON.parse(readFileSync(join(pub, "_routes.json"), "utf8")).exclude).toEqual(["/assets/*", "/_optz/og/*"]);
  expect(readFileSync(join(pub, "_headers"), "utf8")).toContain("/_optz/og/*\n  cache-control: ");
  expect(readdirSync(join(pub, "_optz/og")).sort()).toEqual(["docs", "index.png"]);
  const worker = readFileSync(join(pub, "_worker.js"), "utf8");
  expect(worker.includes('["/_optz/og/index.png","')).toBe(false);
});

test("social images stay in the worker when middleware treats them differently", async () => {
  writeFileSync(join(root, "app/middleware.ts"), `export default async function mw(ctx, next) {
  const res = await next();
  // Middleware sees a social image under its page's path as well.
  if (ctx.url.pathname.includes("docs/a")) res.headers.set("X-Only", "a");
  return res;
}`);
  try {
    const rebuilt = await build({ root, config });
    const og = join(root, "dist/static/_optz/og");
    mkdirSync(join(og, "docs"), { recursive: true });
    writeFileSync(join(og, "index.png"), new Uint8Array([137, 80, 78, 71, 1]));
    writeFileSync(join(og, "docs/a.png"), new Uint8Array([137, 80, 78, 71, 2]));
    const dir = await buildCloudflare({ root, config, manifest: rebuilt, outDir: join(root, "dist/cf-mw") });
    const pub = join(dir, "public");
    expect(JSON.parse(readFileSync(join(pub, "_routes.json"), "utf8")).exclude).toEqual(["/assets/*"]);
    expect(existsSync(join(pub, "_optz"))).toBe(false);
    expect(readFileSync(join(pub, "_worker.js"), "utf8").includes('["/_optz/og/index.png","')).toBe(true);
  } finally {
    rmSync(join(root, "app/middleware.ts"));
  }
});
