// `optz build --target netlify`: a Netlify deploy directory (default <project>/dist/netlify) from a
// finished `optz build`.
//   public/              built files on Netlify's CDN, with clean URLs (docs/index.html becomes
//                        docs.html, served at /docs) and prerendered API bodies under _optz/prerender
//   public/_headers      for every one of those files, the headers the optz server sends for it
//                        (middleware included), asked of the real handler at build time
//   public/_redirects    prerendered GET-only API paths onto their bodies
//   functions/optz/      one Netlify Function (v2, web Request/Response) running the edge worker:
//                        everything the CDN doesn't have a file for, and every POST
//   netlify.toml         `netlify deploy` from dist/netlify
//
// The function claims every path (`/*`) with `preferStatic`, so the CDN answers whenever it has the
// file, and the function answers 404s, redirects, client shells and trailing slashes with the
// handler's own rules. Netlify applies functions before _redirects, so prerendered API paths are
// excluded from the function and rewritten to their bodies instead.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "./handler";
import { outDirFor, type Manifest } from "./manifest";
import { regenerable } from "./regenerable";
import { matchRoute } from "./match";
import { bunPlatform, loadMiddleware, loadStatic } from "./server";
import { buildServerBundle } from "./server-bundle";
import type { ResolvedConfig } from "./types";
import { keepHeaders } from "./vercel";

export interface NetlifyOptions {
  root: string;
  config: ResolvedConfig;
  manifest: Manifest;
  /** Default <root>/dist/netlify. */
  outDir?: string;
}

export interface NetlifyResult {
  outDir: string;
  /** Built files on the CDN. */
  files: number;
  /** Prerendered API responses on the CDN. */
  prerenderedApis: number;
  /** Built paths that middleware doesn't answer with a plain 200, left to the function. */
  gated: string[];
  /** ISR pages, their data and regenerating APIs, left to the function so they stay fresh. */
  regenerating: string[];
}

type HeaderMap = Record<string, string>;
const MUTATIONS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
/** Extensions Netlify maps to the content types prerendered APIs most often use. */
const EXTENSIONS: Record<string, string> = {
  "application/json": "json",
  "text/plain": "txt",
  "text/html": "html",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/csv": "csv",
  "application/rss+xml": "rss",
  "application/atom+xml": "atom",
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

function copy(src: string, dest: string) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

/** One `_headers` rule. Header values can't span lines; anything that does is dropped. */
function rule(path: string, headers: HeaderMap): string {
  const lines = Object.entries(headers).filter(([, v]) => !/[\r\n]/.test(v)).map(([k, v]) => `  ${k}: ${v}`);
  return lines.length ? `${path}\n${lines.join("\n")}\n` : "";
}

export async function buildNetlify({ root, config, manifest, outDir = join(root, "dist/netlify") }: NetlifyOptions): Promise<NetlifyResult> {
  const t0 = performance.now();
  const distStatic = join(outDirFor(root), "static");
  if (!existsSync(join(outDirFor(root), "manifest.json"))) throw new Error("optz: no build found for the Netlify target. Run `optz build` first.");
  const publicDir = join(outDir, "public");
  const functionDir = join(outDir, "functions/optz");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(publicDir, { recursive: true });
  mkdirSync(functionDir, { recursive: true });

  // ---- what goes on the CDN ----
  interface Entry { path: string; src: string; target: string; page?: boolean; api?: string }
  const entries: Entry[] = [];
  for (const file of walk(distStatic)) {
    if (file.endsWith(".br") || file.endsWith(".gz")) continue;
    const rel = relative(distStatic, file).split("\\").join("/");
    if (rel.startsWith("_optz/api/")) continue; // mapped from manifest.apiStatic below
    if (rel === "index.html") entries.push({ path: "/", src: file, target: rel, page: true });
    // Nested pages become <slug>.html, which Netlify serves at /<slug>.
    else if (rel.endsWith("/index.html")) entries.push({ path: `/${rel.slice(0, -"/index.html".length)}`, src: file, target: `${rel.slice(0, -"/index.html".length)}.html`, page: true });
    else if (rel === "404.html") copy(file, join(publicDir, rel));
    else entries.push({ path: `/${rel}`, src: file, target: rel });
  }
  for (const [apiPath, body] of Object.entries(manifest.apiStatic ?? {})) {
    const route = matchRoute(manifest.routes.filter((r) => r.kind === "api" && r.prerendered), apiPath)?.route;
    const ext = EXTENSIONS[body.type.split(";")[0].trim().toLowerCase()];
    // A route that also takes POST (or a type Netlify can't serve from an extension) stays with the function.
    if (!ext || !route) continue;
    const mod = await import(pathToFileURL(join(root, route.file)).href);
    if (MUTATIONS.some((m) => typeof mod[m] === "function")) continue;
    entries.push({ path: apiPath, src: join(distStatic, body.file.replace(/^\//, "")), target: `_optz/prerender${apiPath}.${ext}`, api: apiPath });
  }

  // ---- the headers the server sends for each of them ----
  const app = await createApp({
    manifest,
    config: { ...config, features: { ...config.features, cache: false } },
    files: loadStatic(distStatic),
    platform: bunPlatform(root, config),
    middleware: await loadMiddleware(root, config),
  });
  const rules: string[] = [];
  const redirects: string[] = [];
  const excluded: string[] = [];
  const gated: string[] = [];
  const onCdn = new Set<string>();
  const changing = regenerable(manifest, config);
  const regenerating: string[] = [];
  for (const e of entries) {
    // ISR pages and their data: the function's copy regenerates, a CDN copy wouldn't.
    if (changing(e.path)) {
      regenerating.push(e.path);
      continue;
    }
    const res = await app.fetch(new Request(`https://optz.build${e.path}`));
    void res.body?.cancel().catch(() => {});
    // Middleware refuses or redirects it for an anonymous visitor: not a file anyone may fetch.
    if (res.status !== 200) {
      gated.push(e.path);
      continue;
    }
    if (res.headers.has("set-cookie")) console.warn(`optz: netlify: ${e.path} sets a cookie; the CDN copy drops it`);
    const headers = keepHeaders(res.headers);
    copy(e.src, join(publicDir, e.target));
    onCdn.add(e.path);
    rules.push(rule(e.path, headers));
    if (e.page && e.path !== "/") rules.push(rule(`${e.path}/`, headers));
    if (e.api) {
      redirects.push(`${e.api}  /${e.target}  200`);
      excluded.push(e.api);
      rules.push(rule(`/${e.target}`, headers));
    }
  }
  writeFileSync(join(publicDir, "_headers"), rules.filter(Boolean).join(""));
  if (redirects.length) writeFileSync(join(publicDir, "_redirects"), redirects.join("\n") + "\n");

  // ---- the function: the edge worker, minus what only the CDN serves ----
  // Social images on the CDN can't be rendered by the worker anyway; assets skip middleware.
  await buildServerBundle({
    root, config, manifest, target: "edge",
    outFile: join(functionDir, "worker.mjs"),
    embed: (url) => !url.startsWith("/assets/") && !(url.startsWith("/_optz/og/") && onCdn.has(url)),
  });
  writeFileSync(join(functionDir, "optz.mjs"), functionEntry(excluded));
  writeFileSync(
    join(outDir, "netlify.toml"),
    `# Deploy with: npx netlify deploy --prod (from ${relative(root, outDir) || "."})
[build]
publish = "public"

[functions]
directory = "functions"
`,
  );
  if (existsSync(join(root, "app/scheduled.ts")) || existsSync(join(root, "app/scheduled.js"))) {
    console.warn("optz: app/scheduled.ts isn't wired to Netlify Scheduled Functions; deploy with --target edge to a Cloudflare Worker for that");
  }
  const apis = entries.filter((e) => e.api && onCdn.has(e.path)).length;
  console.log(`optz: Netlify deploy in ${relative(root, outDir) || "."} (${onCdn.size - apis} files and ${apis} prerendered APIs on the CDN${gated.length + regenerating.length ? `, ${gated.length + regenerating.length} left to the function` : ""}) in ${Math.round(performance.now() - t0)} ms`);
  return { outDir, files: onCdn.size - apis, prerenderedApis: apis, gated, regenerating };
}

/** Netlify reads `config` without running the module, so it has to be a literal. */
export function functionEntry(excludedPath: string[]): string {
  return `// Generated by optz build --target netlify.
import worker from "./worker.mjs";

export default (request, context) =>
  worker.fetch(request, process.env, { waitUntil: (promise) => context.waitUntil(promise) });

export const config = ${JSON.stringify({ path: "/*", ...(excludedPath.length ? { excludedPath } : {}), preferStatic: true }, null, 2)};
`;
}
