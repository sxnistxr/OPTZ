// optz build --target netlify: built files on Netlify's CDN with the server's headers, gated and
// regenerating paths left to one function that runs the edge worker.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../src/build";
import type { Manifest } from "../src/manifest";
import { buildNetlify, functionEntry, type NetlifyResult } from "../src/netlify";
import { regenerable } from "../src/regenerable";
import { resolveConfig } from "../src/types";

const temp = join(import.meta.dir, "../.tmp");
mkdirSync(temp, { recursive: true });
const root = mkdtempSync(join(temp, "netlify-"));
const config = resolveConfig({ features: { images: false, mcp: false } });
let manifest: Manifest;
let result: NetlifyResult;
let pub: string;

const files: Record<string, string> = {
  "app/routes/index.tsx": "export default function Home() { return <h1>home</h1>; }\n",
  "app/routes/docs/index.tsx": "export default function Docs() { return <h1>docs</h1>; }\n",
  "app/routes/docs/intro.tsx": "export default function Intro() { return <h1>intro</h1>; }\n",
  "app/routes/private.tsx": "export default function Private() { return <h1>secret</h1>; }\n",
  "app/routes/news.tsx": `export const revalidate = 60;
let n = 0;
export const loader = () => ({ n: ++n });
export default function News({ data }: { data: { n: number } }) { return <h1>news {data.n}</h1>; }
`,
  "app/api/hello.ts": 'export const prerender = true;\nexport const GET = () => Response.json({ hello: "world" });\n',
  "app/api/form.ts": 'export const prerender = true;\nexport const GET = () => Response.json({ form: 1 });\nexport const POST = () => Response.json({ ok: true });\n',
  "app/api/live.ts": "export const GET = () => Response.json({ now: 1 });\n",
  "app/middleware.ts": `import { defineMiddleware } from "optz";
export default defineMiddleware(async (ctx, next) => {
  if (ctx.url.pathname === "/private" && !ctx.request.headers.get("cookie")?.includes("member=1")) return new Response("Forbidden", { status: 403 });
  const res = await next();
  res.headers.set("X-Test", "mw");
  return res;
});
`,
  "app/scheduled.ts": "export default async function scheduled() {}\n",
  "public/robots.txt": "User-agent: *\n",
};

beforeAll(async () => {
  for (const [f, s] of Object.entries(files)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), s);
  }
  manifest = await build({ root, config });
  result = await buildNetlify({ root, config, manifest });
  pub = join(result.outDir, "public");
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("lays pages out the way Netlify serves them", () => {
  expect(result.outDir).toBe(join(root, "dist/netlify"));
  expect(existsSync(join(pub, "index.html"))).toBe(true);
  expect(existsSync(join(pub, "docs.html"))).toBe(true);
  expect(existsSync(join(pub, "docs/intro.html"))).toBe(true);
  expect(existsSync(join(pub, "robots.txt"))).toBe(true);
  expect(existsSync(join(pub, "docs/index.html"))).toBe(false);
  expect(readFileSync(join(result.outDir, "netlify.toml"), "utf8")).toContain('publish = "public"');
});

test("keeps gated and regenerating paths off the CDN", () => {
  expect(result.gated).toContain("/private");
  expect(existsSync(join(pub, "private.html"))).toBe(false);
  expect(result.regenerating).toContain("/news");
  expect(existsSync(join(pub, "news.html"))).toBe(false);
});

test("writes the server's headers for each file, with and without the trailing slash", () => {
  const headers = readFileSync(join(pub, "_headers"), "utf8");
  expect(headers).toMatch(/^\/docs\n(  .+\n)*  x-test: mw\n/m);
  expect(headers).toMatch(/^\/docs\/\n/m);
  expect(headers).not.toMatch(/^\/private\n/m);
  expect(headers).not.toMatch(/^\/news\n/m);
  // Transport headers aren't copied.
  expect(headers).not.toMatch(/content-length|content-encoding/i);
});

test("serves GET-only prerendered APIs from the CDN and leaves the rest to the function", () => {
  expect(result.prerenderedApis).toBe(1);
  expect(readFileSync(join(pub, "_optz/prerender/api/hello.json"), "utf8")).toBe('{"hello":"world"}');
  expect(readFileSync(join(pub, "_redirects"), "utf8")).toBe("/api/hello  /_optz/prerender/api/hello.json  200\n");
  expect(existsSync(join(pub, "_optz/prerender/api/form.json"))).toBe(false);
  const entry = readFileSync(join(result.outDir, "functions/optz/optz.mjs"), "utf8");
  expect(entry).toContain('"excludedPath": [\n    "/api/hello"\n  ]');
  expect(entry).toContain('"preferStatic": true');
});

test("the function answers what the CDN doesn't, with middleware", async () => {
  const { default: handler } = await import(join(result.outDir, "functions/optz/optz.mjs"));
  const pending: Promise<unknown>[] = [];
  const context = { waitUntil: (p: Promise<unknown>) => pending.push(p) };
  const get = (path: string, init?: RequestInit) => handler(new Request(`https://site.netlify.app${path}`, init), context) as Promise<Response>;

  const denied = await get("/private");
  expect(denied.status).toBe(403);
  const member = await get("/private", { headers: { cookie: "member=1" } });
  expect([member.status, member.headers.get("x-test")]).toEqual([200, "mw"]);
  expect((await member.text()).includes("secret")).toBe(true);

  const news = await get("/news");
  expect(news.status).toBe(200);
  expect((await news.text()).replace(/<!-- -->/g, "")).toMatch(/news \d+/);

  expect(await (await get("/api/live")).json()).toEqual({ now: 1 });
  expect(await (await get("/api/form", { method: "POST" })).json()).toEqual({ ok: true });
  expect((await get("/missing")).status).toBe(404);
  await Promise.all(pending);
}, 30_000);

test("functionEntry writes a literal config Netlify can read without running it", () => {
  expect(functionEntry([])).toContain('export const config = {\n  "path": "/*",\n  "preferStatic": true\n};');
  expect(functionEntry(["/api/a"])).toContain('"excludedPath": [\n    "/api/a"\n  ]');
});

test("regenerable() covers ISR pages, tagged pages, their data and locale prefixes", () => {
  const changing = regenerable(manifest, config);
  expect(changing("/news")).toBe(true);
  expect(changing("/_optz/data/news.json")).toBe(true);
  expect(changing("/docs")).toBe(false);
  expect(changing("/_optz/data/docs.json")).toBe(false);
  expect(changing("/_optz/og/news.png")).toBe(false);
  const i18n = resolveConfig({ i18n: { locales: ["en", "fr"], defaultLocale: "en" } });
  expect(regenerable(manifest, i18n)("/fr/news")).toBe(true);
});
