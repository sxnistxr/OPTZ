// `optz build --target cloudflare`: a Cloudflare Pages project (default <project>/dist/cloudflare)
// from a finished `optz build`.
//   public/_worker.js   the --target edge worker (Pages "advanced mode"), minus the hashed assets
//   public/assets/      hashed JS and CSS, served by Pages' CDN without waking the worker
//   public/_optz/og/    built social images, the same way, when every one of them gets the same
//                       headers from the app (middleware included); otherwise the worker keeps them
//   public/_routes.json which paths skip the worker (Pages allows 100 rules, and pages need the
//                       worker anyway for their exact headers and middleware)
//   public/_headers     the headers the optz server sends for those files
//   wrangler.toml       `npx wrangler pages deploy` from dist/cloudflare
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createApp } from "./handler";
import type { Manifest } from "./manifest";
import { bunPlatform, loadMiddleware, loadStatic } from "./server";
import { buildServerBundle } from "./server-bundle";
import type { ResolvedConfig } from "./types";

export interface CloudflareOptions {
  root: string;
  config: ResolvedConfig;
  manifest: Manifest;
  /** Default <root>/dist/cloudflare. */
  outDir?: string;
}

/** Cloudflare's limits on the worker, compressed: Workers Free and Workers Paid. */
const FREE_LIMIT = 3 << 20;
const PAID_LIMIT = 10 << 20;

export const ASSET_HEADERS = "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n";
const OG = "/_optz/og/";
/** Headers Pages sets itself, or that differ per file anyway. */
const OWN_HEADERS = new Set(["content-type", "content-length", "etag", "vary", "date", "age", "content-encoding", "last-modified"]);

function walk(dir: string, base = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name), `${base}/${e.name}`) : /\.(br|gz)$/.test(e.name) ? [] : [`${base}/${e.name}`]);
}

/**
 * The headers to send with every built social image, if the app sends them all the same ones to
 * an anonymous GET (with middleware). Undefined when there are none, or they differ.
 */
export async function uniformHeaders(root: string, config: ResolvedConfig, manifest: Manifest, urls: string[]): Promise<Record<string, string> | undefined> {
  if (!urls.length) return undefined;
  const app = await createApp({
    manifest,
    config: { ...config, features: { ...config.features, cache: false } },
    files: loadStatic(join(root, "dist/static")),
    platform: bunPlatform(root, config),
    middleware: await loadMiddleware(root, config),
  });
  let shared: string | undefined;
  for (const url of urls) {
    const res = await app.fetch(new Request(new URL(url, config.site?.url ?? "http://localhost")));
    await res.body?.cancel();
    if (res.status !== 200) return undefined;
    const kept = [...res.headers].filter(([name]) => !OWN_HEADERS.has(name.toLowerCase())).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify(kept);
    if (shared !== undefined && key !== shared) return undefined;
    shared = key;
  }
  return Object.fromEntries(JSON.parse(shared!) as [string, string][]);
}

const headerRule = (pattern: string, headers: Record<string, string>) =>
  pattern + "\n" + Object.entries(headers).map(([name, value]) => `  ${name}: ${value}\n`).join("");

export function projectName(config: ResolvedConfig): string {
  const host = config.site?.url ? new URL(config.site.url).hostname : "";
  return (host.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "optz-app").slice(0, 58);
}

export async function buildCloudflare({ root, config, manifest, outDir = join(root, "dist/cloudflare") }: CloudflareOptions): Promise<string> {
  const t0 = performance.now();
  const publicDir = join(outDir, "public");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(publicDir, { recursive: true });

  // Built social images leave the worker when the CDN can send them exactly as the app would.
  // (The edge worker can't render new ones, so it loses nothing.)
  const ogUrls = walk(join(root, "dist/static/_optz/og")).map((f) => OG.slice(0, -1) + f);
  const ogHeaders = await uniformHeaders(root, config, manifest, ogUrls);
  const offload = (url: string) => url.startsWith("/assets/") || (!!ogHeaders && url.startsWith(OG));

  const worker = join(publicDir, "_worker.js");
  await buildServerBundle({ root, config, manifest, target: "edge", outFile: worker, embed: (url) => !offload(url) });

  // Pages compresses on its own, so the .br and .gz copies stay behind.
  const copy = (from: string, to: string) => {
    if (existsSync(from)) cpSync(from, to, { recursive: true, filter: (src) => !/\.(br|gz)$/.test(src) });
  };
  copy(join(root, "dist/static/assets"), join(publicDir, "assets"));
  const exclude = ["/assets/*"];
  let headers = ASSET_HEADERS;
  if (ogHeaders) {
    copy(join(root, "dist/static/_optz/og"), join(publicDir, "_optz/og"));
    exclude.push(OG + "*");
    headers += headerRule(OG + "*", ogHeaders);
  }
  writeFileSync(join(publicDir, "_routes.json"), JSON.stringify({ version: 1, include: ["/*"], exclude }, null, 2) + "\n");
  writeFileSync(join(publicDir, "_headers"), headers);

  const scheduled = existsSync(join(root, "app/scheduled.ts")) || existsSync(join(root, "app/scheduled.js"));
  writeFileSync(
    join(outDir, "wrangler.toml"),
    `# Deploy with: npx wrangler pages deploy (from ${relative(root, outDir) || "."})
name = "${projectName(config)}"
pages_build_output_dir = "public"
compatibility_date = "2026-09-01"
# The request context uses AsyncLocalStorage: explicit, so older compatibility dates work too.
compatibility_flags = ["nodejs_als"]
`,
  );
  if (scheduled) console.warn("optz: app/scheduled.ts doesn't run on Cloudflare Pages (it has no Cron Triggers); deploy with --target edge to a Worker for that");

  const compressed = Bun.gzipSync(readFileSync(worker)).length;
  const mb = (n: number) => (n / 1048576).toFixed(1) + " MB";
  if (compressed > PAID_LIMIT) console.warn(`optz: the worker is ${mb(compressed)} compressed, over Cloudflare's 10 MB limit. Built files outside /assets (images, downloads) are embedded in it: serve large ones from elsewhere`);
  else if (compressed > FREE_LIMIT) console.warn(`optz: the worker is ${mb(compressed)} compressed, over the 3 MB limit on Workers Free (10 MB on Workers Paid)`);
  console.log(`optz: Cloudflare Pages project in ${relative(root, outDir) || "."} (worker ${mb(compressed)} compressed) in ${Math.round(performance.now() - t0)} ms`);
  return outDir;
}
