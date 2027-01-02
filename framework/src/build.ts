import { serverBoundaries } from "./boundaries";
import { codeLiteral } from "./code-literal";
// `optz build`: everything a production server (or a plain static host) needs, in dist/.
//
//   dist/static/            servable as-is: pre-rendered pages (path/index.html), their data
//                           (/_optz/data/*.json, SPA mode), hashed assets (/assets/*),
//                           public/ files, and .gz/.br next to every text file
//   dist/manifest.json      routes, render modes, chunks and redirects, for `optz start`
import { brotliCompress, constants as zc, gzip } from "node:zlib";
import { availableParallelism } from "node:os";
import { promisify } from "node:util";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, cp, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, win32 } from "node:path";
import type { BunPlugin } from "bun";
import { writeTypes } from "./codegen";
import { outDirFor, type Manifest, type ManifestRoute } from "./manifest";
export { outDirFor, type Manifest, type ManifestRoute };
import { actionStubs, scanActions } from "./actions";
import { prerenderHeaders } from "./static";
import { createApp } from "./handler";
import { apiStaticPath, htmlPath, ogPath, type ManifestSlot } from "./manifest";
import { islandId, registerIslandLoader } from "./plugin";
import { dataPath, fillPattern, scanApi, scanMcp, scanRoutes, sortRoutes, type Route } from "./routes";
import { bunPlatform } from "./server";
import type { ApiModule, Hydrate, PageModule, RenderMode, ResolvedConfig } from "./types";

export interface BuildOptions {
  root: string;
  config: ResolvedConfig;
  dev?: boolean;
  /** For `optz export`: refuse server-only features. */
  exportOnly?: boolean;
}

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);
const hash = (b: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(b).digest("hex").slice(0, 10);
const rel = (root: string, f: string) => relative(root, f);

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const visit = (d: string) => {
    const entries = readdirSync(d, { withFileTypes: true });
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const f = join(d, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && statSync(f).isDirectory())) visit(f);
      else out.push(f);
    }
  };
  visit(dir);
  return out;
}

/** Let active writes finish before reporting a failed build. */
async function settle<T extends readonly unknown[]>(...tasks: T): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  }) as { [K in keyof T]: Awaited<T[K]> };
}

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const work = async () => {
    try {
      while (!failed && next < items.length) await fn(items[next++]);
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  await settle(...Array.from({ length: Math.min(concurrency, items.length) }, work));
}

/** Removes server-only exports (loader, paths) from route files in SPA browser bundles, and
 *  the imports only they used, so server code (fs, secrets) never reaches the browser. */
function stripServerExports(routesDir: string): BunPlugin {
  const transpiler = new Bun.Transpiler({
    loader: "tsx",
    exports: { eliminate: ["loader", "paths", "cache", "head", "config", "revalidate", "tags", "dynamicParams"] },
    // Keep the import bindings while eliminating exports. Trimming in this pass can
    // turn an import used only by a removed export into a side-effect-only import.
    trimUnusedImports: false,
    tsconfig: JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "react" } }),
  });
  const trimImports = new Bun.Transpiler({ loader: "js", trimUnusedImports: true, treeShaking: true });
  return {
    name: "optz-strip-server-exports",
    setup(build) {
      build.onLoad({ filter: /\.(tsx|jsx)$/ }, async (args) => {
        if (!args.path.startsWith(routesDir)) return undefined;
        let js = trimImports.transformSync(transpiler.transformSync(await Bun.file(args.path).text()));
        // transformSync emits calls to renamed JSX runtime helpers (jsx_ab12cd34, ...) without
        // the import that defines them; add it for exactly the helpers used.
        const helpers = [...new Set(js.match(/\b(?:jsxs?|Fragment)_[a-z0-9]{8}\b/g) ?? [])];
        if (helpers.length) js = `import { ${helpers.map((h) => `${h.slice(0, h.lastIndexOf("_"))} as ${h}`).join(", ")} } from "react/jsx-runtime";\n${js}`;
        return { contents: js, loader: "js" };
      });
    },
  };
}

/** Browser bundles only: React's API, Preact's ~4 KB runtime. */
function preactAlias(root: string): BunPlugin {
  const map: Record<string, string> = {
    react: "preact/compat",
    "react-dom": "preact/compat",
    "react-dom/client": "preact/compat/client",
    "react/jsx-runtime": "preact/jsx-runtime",
    "react/jsx-dev-runtime": "preact/jsx-runtime",
  };
  return {
    name: "optz-preact",
    setup(build) {
      build.onResolve({ filter: /^react(-dom)?(\/client|\/jsx-runtime|\/jsx-dev-runtime)?$/ }, (args) => {
        const target = map[args.path];
        return target ? { path: Bun.resolveSync(target, root) } : undefined;
      });
    },
  };
}

const TEXT = /\.(html|js|mjs|css|json|svg|txt|xml|map)$/;

/** Writes .gz (level 9) and .br (quality 11) next to every text file. Files whose bytes match
 *  the previous build (`previous`, the dist/static being replaced) reuse its compressed copies,
 *  so an unchanged file costs a read and a compare instead of a brotli 11 pass. */
export async function precompress(dir: string, previous?: string): Promise<{ compressed: number; reused: number }> {
  const files = walk(dir).filter((f) => TEXT.test(f));
  const counts = { compressed: 0, reused: 0 };
  if (files.length === 0) return counts;
  const concurrency = Math.max(4, Math.min(16, availableParallelism()));
  await runPool(files, concurrency, async (f) => {
    const buf = await readFile(f);
    if (buf.length < 512) return;
    if (previous && (await reuseCompressed(f, buf, join(previous, relative(dir, f))))) {
      counts.reused++;
      return;
    }
    await settle(
      gzipAsync(buf, { level: 9 }).then((gz) => writeFile(`${f}.gz`, gz)),
      brotliAsync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 11, [zc.BROTLI_PARAM_SIZE_HINT]: buf.length } }).then((br) => writeFile(`${f}.br`, br)),
    );
    counts.compressed++;
  });
  return counts;
}

async function reuseCompressed(f: string, buf: Buffer, old: string): Promise<boolean> {
  try {
    if (!existsSync(`${old}.br`) || !existsSync(`${old}.gz`)) return false;
    if (!buf.equals(await readFile(old))) return false;
    await settle(copyFile(`${old}.gz`, `${f}.gz`), copyFile(`${old}.br`, `${f}.br`));
    return true;
  } catch {
    // A copy that failed halfway is overwritten by compressing afresh.
    return false;
  }
}

const FRAMEWORK_CSS =
  "optz-island,optz-script{display:contents}html.optz-navigating{cursor:progress}" +
  // Cross-document view transitions: a short cross-fade between pages (Chromium, Safari 18.2+).
  // Only with scripting on: with JavaScript disabled, Chromium never finishes the transition and
  // the page stops taking clicks.
  "@media (scripting:enabled){@view-transition{navigation:auto}}::view-transition-old(root),::view-transition-new(root){animation-duration:.16s}" +
  "@media (prefers-reduced-motion:reduce){::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none!important}}" +
  ".optz-img{max-width:100%;height:auto}.optz-img-fill{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}" +
  // Navigation moves focus to <main> (tabindex=-1) for screen readers: no ring for that.
  "[tabindex='-1']:focus:not(:focus-visible){outline:none}" +
  ".optz-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}\n";

/** Build tools are optional peers: found in the project, else next to optz, else a clear error. */
export function resolvePeer(spec: string, root: string, what: string, install: string): string {
  for (const from of [root, import.meta.dir]) {
    try {
      return Bun.resolveSync(spec, from);
    } catch {}
  }
  throw new Error(`optz: ${what} needs ${install.split(" ")[0]}. Install it: bun add -d ${install}`);
}

async function compileTailwindCss(root: string, config: ResolvedConfig, assetsDir: string, dev?: boolean): Promise<Uint8Array | null> {
  const entry = join(root, config.css ?? "app/styles.css");
  if (!existsSync(entry)) return null;
  const cliPkg = resolvePeer("@tailwindcss/cli/package.json", root, `${config.css ?? "app/styles.css"} (Tailwind CSS)`, "tailwindcss @tailwindcss/cli");
  const pkg = JSON.parse(readFileSync(cliPkg, "utf8"));
  const bin = join(dirname(cliPkg), typeof pkg.bin === "string" ? pkg.bin : (Object.values(pkg.bin)[0] as string));
  const tmp = join(assetsDir, "styles.tmp.css");
  const p = Bun.spawn([process.execPath, bin, "-i", entry, "-o", tmp, ...(dev ? [] : ["--minify"])], { cwd: root, stderr: "pipe" });
  const [exitCode, stderrText] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (exitCode !== 0) throw new Error(`tailwind failed:\n${stderrText}`);
  const compiled = await readFile(tmp);
  rmSync(tmp, { force: true });
  return compiled;
}

async function emitCss(assetsDir: string, tailwindCss: Uint8Array | null, extra = ""): Promise<string[]> {
  const suffix = FRAMEWORK_CSS + extra;
  let css: Uint8Array | string;
  if (tailwindCss) {
    const suffixBytes = new TextEncoder().encode(suffix);
    const merged = new Uint8Array(tailwindCss.byteLength + suffixBytes.byteLength);
    merged.set(tailwindCss, 0);
    merged.set(suffixBytes, tailwindCss.byteLength);
    css = merged;
  } else {
    css = suffix;
  }
  const name = `styles-${hash(css)}.css`;
  await writeFile(join(assetsDir, name), css);
  return [`/assets/${name}`];
}

export async function build({ root, config, dev, exportOnly }: BuildOptions): Promise<Manifest> {
  const t0 = performance.now();
  const routesDir = join(root, "app/routes");
  // Production builds go to dist.next and replace dist only when everything succeeded, so a
  // failed build leaves the last good one in place (and a running server's files untouched).
  const final = outDirFor(root, dev);
  const out = dev ? final : `${final}.next`;
  const staticDir = join(out, "static");
  const assetsDir = join(staticDir, "assets");
  const gen = join(root, ".optz/gen");
  const islandsMode = config.client.mode === "islands";
  if (islandsMode) registerIslandLoader(root);
  rmSync(out, { recursive: true, force: true });
  rmSync(gen, { recursive: true, force: true });
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(gen, { recursive: true });

  const table = scanRoutes(routesDir);
  const apis = config.features.api ? scanApi(join(root, "app/api")) : [];
  const pages = table.routes;
  writeTypes(root, pages, apis);
  const all = sortRoutes([...pages, ...apis]);
  const actions = config.features.actions ? scanActions(root) : {};
  const mcpFiles = config.features.mcp ? scanMcp(root) : [];
  if (!islandsMode && (table.slots.length || table.intercepts.length)) throw new Error("parallel and intercepting routes need client.mode \"islands\"");
  // Prerendered pages arrive by real navigation, which can't keep parallel slots or open an
  // intercepted route in place, so apps with either keep the HTML-swap navigation.
  const speculate = islandsMode && config.client.speculation && !dev && !table.slots.length && !table.intercepts.length;

  interface Mode {
    render: RenderMode;
    hasLoader: boolean;
    revalidate?: number;
    dynamicParams?: boolean;
    tags?: string[];
  }
  const modes = new Map<Route, Mode>();
  const pageMods = new Map<string, PageModule>();
  const apiMods = new Map<Route, ApiModule>();
  const apiModsByRel = new Map<string, ApiModule>();

  const allPageRoutes = [...pages, ...table.intercepts, ...table.slots.flatMap((s) => [...s.routes, ...s.intercepts])];
  let mcpCounts = { tools: 0, prompts: 0, resources: 0 };

  const mcpTask = mcpFiles.length
    ? (async () => {
        const { createMcpServer } = await import("./mcp");
        const s = createMcpServer({ config, modules: await Promise.all(mcpFiles.map(async (file) => ({ file, mod: await import(join(root, file)) }))) });
        mcpCounts = { tools: s.tools.size, prompts: s.prompts.size, resources: s.resources.length };
      })()
    : Promise.resolve();

  await settle(
    mcpTask,
    settle(
      ...allPageRoutes.map(async (r) => {
        const mod = (await import(r.file)) as PageModule;
        if (typeof mod.default !== "function") throw new Error(`${rel(root, r.file)}: a page must export a default React component`);
        pageMods.set(rel(root, r.file), mod);
        modes.set(r, { render: mod.config?.render ?? "static", hasLoader: typeof mod.loader === "function", revalidate: mod.revalidate, dynamicParams: mod.dynamicParams, tags: mod.tags });
      }),
    ),
    settle(
      ...apis.map(async (r) => {
        const mod = (await import(r.file)) as ApiModule;
        apiMods.set(r, mod);
        apiModsByRel.set(rel(root, r.file), mod);
      }),
    ),
  );

  const dynamic = pages.filter((r) => modes.get(r)!.render === "dynamic" || modes.get(r)!.revalidate !== undefined || modes.get(r)!.dynamicParams);
  if (dynamic.length && !config.features.dynamic) {
    throw new Error(`features.dynamic is off, but these pages render at request time (dynamic, revalidate or dynamicParams):\n${dynamic.map((r) => `  ${r.pattern}`).join("\n")}`);
  }
  if (exportOnly) {
    const needServer = [
      ...apis.filter((r) => !apiMods.get(r)!.prerender).map((r) => `  ${r.pattern} (API route)`),
      ...dynamic.map((r) => `  ${r.pattern} (rendered at request time)`),
      ...Object.values(actions).map((a) => `  ${a.file} (Server Actions)`),
      ...mcpFiles.map((f) => `  ${f} (MCP)`),
    ];
    if (needServer.length) throw new Error(`optz export makes a static site, but these need a server:\n${needServer.join("\n")}`);
  }

  // ---- browser bundles ----
  const entryFile = join(gen, "entry.tsx");
  const plugins: BunPlugin[] = [actionStubs(root, actions), serverBoundaries(new Set(Object.values(actions).map((a) => join(root, a.file))))];
  // Dev (islands): React from one vendor bundle, so Fast Refresh can hot-swap island code.
  const hot = !!dev && islandsMode;
  if (hot) {
    const { buildDevVendor, refreshFix, vendorShims } = await import("./dev-vendor");
    await buildDevVendor(root, assetsDir);
    plugins.push(vendorShims(root), refreshFix(root));
  } else if (config.client.runtime === "preact") plugins.push(preactAlias(root));
  const preloadOf = new Map<Route, string[]>();
  const islands: Record<string, string> = {};
  const bundleTask = (async () => {
    if (islandsMode) {
      // A tiny entry (navigation + island loader) and one chunk per island. React is pulled in
      // by island chunks only, so pages without islands never download it.
      const files = walk(join(root, "app")).filter((f) => /\.island\.(tsx|jsx)$/.test(f));
      const islandMods = await Promise.all(files.map((f) => import(f) as Promise<{ hydrate?: Hydrate }>));
      const wrappers: string[] = [];
      const lines: string[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const mod = islandMods[i];
        const w = join(gen, `i${i}.tsx`);
        writeFileSync(w, `import C from ${codeLiteral(f)};\nimport { hydrateIsland } from "optz/hydrate";\nexport default (el: Element, props: Record<string, unknown>, ctx: any) => hydrateIsland(el, C as any, props, ctx);\n`);
        wrappers.push(w);
        lines.push(`  ${codeLiteral(islandId(root, f))}: { load: () => import("./i${i}.tsx"), hydrate: ${codeLiteral(mod.hydrate ?? "load")} },`);
      }
      // Speculation rules (dev: off, so edits are never served from a stale prerender).
      const speculation = speculate;
      writeFileSync(entryFile, `${hot ? 'import "/assets/dev-vendor/refresh.js";\n' : ""}import { startIslands } from "optz/islands";\nstartIslands({\n${lines.join("\n")}\n}, ${codeLiteral({ navigation: config.client.navigation, prefetch: config.client.prefetch, speculation })});\n`);
      const result = await bundle([entryFile, ...wrappers], assetsDir, dev, plugins, hot, config);
      const entryUrl = entryUrls(result, assetsDir);
      files.forEach((f, i) => (islands[islandId(root, f)] = entryUrl(wrappers[i])));
      return entryUrl(entryFile);
    } else {
      // SPA: the whole page hydrates; one chunk per page and layout.
      const layoutFiles = [...new Set(pages.flatMap((r) => r.layouts))];
      const errorFiles = [...new Set(pages.flatMap((r) => (r.error ? [r.error] : [])))];
      const wrapper = (name: string, file: string) => {
        const p = join(gen, `${name}.tsx`);
        writeFileSync(p, `export * from ${codeLiteral(file)};\nexport { default } from ${codeLiteral(file)};\n`);
        return p;
      };
      const pageW = pages.map((r, i) => wrapper(`p${i}`, r.file));
      const layoutW = layoutFiles.map((f, i) => wrapper(`l${i}`, f));
      const errorW = errorFiles.map((f, i) => wrapper(`e${i}`, f));
      const imp = (p: string) => `() => import(${codeLiteral("./" + relative(gen, p))})`;
      const i18n = config.i18n ? { locales: config.i18n.locales, defaultLocale: config.i18n.defaultLocale, prefixDefault: config.i18n.prefixDefault } : undefined;
      writeFileSync(
        entryFile,
        `import { start } from "optz/runtime";\nstart([\n${pages
          .map((r, i) => {
            const m = modes.get(r)!;
            return `  { pattern: ${codeLiteral(r.pattern)}, segments: ${codeLiteral(r.segments)}, render: ${codeLiteral(m.render === "static" && (m.revalidate !== undefined || m.dynamicParams) ? "dynamic" : m.render)}, hasLoader: ${m.hasLoader}, load: ${imp(pageW[i])}, layouts: [${r.layouts.map((l) => imp(layoutW[layoutFiles.indexOf(l)])).join(", ")}]${r.error ? `, error: ${imp(errorW[errorFiles.indexOf(r.error)])}` : ""} },`;
          })
          .join("\n")}\n], ${codeLiteral(i18n ?? null)});\n`,
      );
      const result = await bundle([entryFile, ...pageW, ...layoutW, ...errorW], assetsDir, dev, [...plugins, stripServerExports(routesDir)], false, config);
      const entryUrl = entryUrls(result, assetsDir);
      const layouts = new Map(layoutFiles.map((file, i) => [file, entryUrl(layoutW[i])]));
      pages.forEach((r, i) => preloadOf.set(r, [entryUrl(pageW[i]), ...r.layouts.map((l) => layouts.get(l)!)]));
      return entryUrl(entryFile);
    }
  })();

  const tailwindTask = compileTailwindCss(root, config, gen, dev);
  const fontsTask = config.fonts?.length && !dev
    ? import("./fonts").then((m) => m.buildFonts(config.fonts!, assetsDir))
    : { css: "", preload: [] as string[] };
  const [entryUrl, tailwindCss, fonts] = await settle(bundleTask, tailwindTask, fontsTask);
  const css = await emitCss(assetsDir, tailwindCss, fonts.css);
  // Keep the public/ overlay deterministic even when a project provides an asset at the same path.
  const publicDir = join(root, "public");
  if (existsSync(publicDir)) await cp(publicDir, staticDir, { recursive: true });

  const madeDirs = new Set<string>([staticDir, assetsDir]);
  const write = (file: string, content: string | Uint8Array) => {
    const dir = dirname(file);
    if (!madeDirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      madeDirs.add(dir);
    }
    writeFileSync(file, content);
  };

  if (speculate) {
    // Prerender same-site pages when a link is hovered or pressed (Chromium). Served as a file
    // named by the Speculation-Rules response header: no inline script, so CSP stays strict.
    write(join(staticDir, "_optz/speculation.json"), JSON.stringify({
      prerender: [{ where: { and: [{ href_matches: "/*" }, { not: { href_matches: ["/api/*", "/_optz/*"] } }, { not: { selector_matches: "[data-reload], [download], [target=_blank]" } }] }, eagerness: "moderate" }],
    }));
  }

  const toManifest = (r: Route): ManifestRoute => {
    const m = modes.get(r);
    const api = apiMods.get(r);
    return {
      pattern: r.pattern,
      segments: r.segments,
      file: rel(root, r.file),
      kind: r.kind,
      render: m?.render ?? "dynamic",
      hasLoader: m?.hasLoader ?? false,
      layouts: r.layouts.map((l) => rel(root, l)),
      error: r.error && rel(root, r.error),
      loading: r.loading && rel(root, r.loading),
      og: r.og && rel(root, r.og),
      preload: preloadOf.get(r) ?? [],
      revalidate: m?.revalidate ?? api?.revalidate,
      dynamicParams: m?.dynamicParams,
      tags: m?.tags ?? api?.tags,
      prerendered: api?.prerender || undefined,
      scope: r.scope,
    };
  };
  const manifest: Manifest = {
    version: 3,
    builtAt: Date.now(),
    mode: config.client.mode,
    entry: entryUrl,
    css,
    islands,
    routes: all.map(toManifest),
    notFound: table.notFound && rel(root, table.notFound),
    rootLayouts: table.rootLayouts.map((l) => rel(root, l)),
    redirects: {},
    slots: table.slots.map(
      (s): ManifestSlot => ({ name: s.name, layout: rel(root, s.layout), routes: s.routes.map(toManifest), intercepts: s.intercepts.map(toManifest), default: s.default && rel(root, s.default) }),
    ),
    intercepts: table.intercepts.map(toManifest),
    actions,
    fonts: fonts.preload,
    apiStatic: {},
    ...(mcpFiles.length ? { mcp: mcpFiles } : {}),
  };

  // ---- pre-render static pages, client shells, API routes and OG images (production only) ----
  // Rendered through the same handler that serves requests, so what's built is exactly what a
  // request would have produced.
  let rendered = 0;
  if (!dev) {
    const platform = bunPlatform(root, config);
    const app = await createApp({ manifest, config: { ...config, features: { ...config.features, cache: false } }, files: new Map(), platform, prerender: true });
    const get = (path: string, headers?: Record<string, string>) => app.fetch(headers ? new Request("http://build" + path, { headers }) : new Request("http://build" + path));
    const locales = config.i18n?.locales ?? [undefined];
    const localized = (path: string, l?: string) =>
      !l || !config.i18n || (l === config.i18n.defaultLocale && !config.i18n.prefixDefault) ? path : `/${l}${path === "/" ? "" : path}`;

    const tasks: Array<() => Promise<void>> = [];

    for (const mr of manifest.routes) {
      if (mr.kind === "api") {
        const mod = apiModsByRel.get(mr.file)!;
        if (!mod.prerender) continue;
        const hasParams = mr.segments.some((s) => s.kind !== "static");
        if (hasParams && !mod.paths) throw new Error(`${mr.file}: a prerendered API route with parameters needs \`export function paths()\``);
        const paramSets = hasParams ? await mod.paths!() : [{}];
        for (const params of paramSets) {
          tasks.push(async () => {
            const path = fillPattern(mr.segments, params);
            const res = await get(path);
            if (res.status !== 200) throw new Error(`${mr.file}: GET ${path} answered ${res.status} at build time`);
            write(join(staticDir, apiStaticPath(path)), new Uint8Array(await res.arrayBuffer()));
            manifest.apiStatic[path] = { file: apiStaticPath(path), type: res.headers.get("content-type") ?? "application/json", headers: prerenderHeaders(res.headers) };
            rendered++;
          });
        }
        continue;
      }
      const page = pageMods.get(mr.file) ?? ((await import(join(root, mr.file))) as PageModule);
      if (!page || mr.render === "dynamic") continue;
      if (mr.render === "client") {
        mr.shell = `/_optz/shells/${hash(mr.pattern)}.html`;
        const shellPath = mr.shell;
        tasks.push(async () => {
          const res = await get(mr.pattern.replace(/\[\[?\.{0,3}(\w+)\]?\]/g, "_$1_"));
          if (res.status !== 200) throw new Error(`${mr.file}: rendering its shell failed (${res.status})`);
          write(join(staticDir, shellPath), await res.text());
          rendered++;
        });
        continue;
      }
      const needsPaths = mr.segments.some((s) => s.kind === "param" || s.kind === "rest");
      if (needsPaths && !page.paths && !mr.dynamicParams) {
        throw new Error(`${mr.file}: a static page with parameters needs \`export function paths()\` (or \`export const dynamicParams = true\`, or \`export const config = { render: "dynamic" }\`)`);
      }
      for (const locale of locales) {
        const sets = page.paths ? await page.paths({ locale }) : needsPaths ? [] : [{}];
        for (const params of sets) {
          tasks.push(async () => {
            const path = localized(fillPattern(mr.segments, params), locale);
            const res = await get(path);
            if (res.status >= 300 && res.status < 400) {
              const location = res.headers.get("Location") ?? "/";
              manifest.redirects[path] = { status: res.status, location };
              write(join(staticDir, dataPath(path)), JSON.stringify({ redirect: location }));
              return;
            }
            if (res.status >= 500) throw new Error(`${mr.file}: rendering ${path} failed (see the error above)`);
            if (res.status !== 200) return;
            const htmlText = await res.text();
            write(join(staticDir, htmlPath(path)), htmlText);
            const extras: Array<Promise<void>> = [];
            if (!islandsMode) {
              extras.push(
                get(dataPath(path)).then(async (d) => {
                  if (d.status === 200) write(join(staticDir, dataPath(path)), await d.text());
                }),
              );
            }
            if (mr.og) {
              extras.push(
                get(ogPath(path)).then(async (og) => {
                  if (og.status === 200) write(join(staticDir, ogPath(path)), new Uint8Array(await og.arrayBuffer()));
                }),
              );
            }
            await settle(...extras);
            rendered++;
          });
        }
      }
    }
    if (manifest.notFound) {
      for (const locale of locales) {
        tasks.push(async () => {
          const res = await get(`/_optz/404${locale ? `?locale=${locale}` : ""}`);
          const file = locale && localized("/", locale) !== "/" ? `${locale}/404.html` : "404.html";
          if (res.status === 404 && (res.headers.get("content-type") ?? "").includes("html")) write(join(staticDir, file), await res.text());
        });
      }
    }

    await runPool(tasks, PRERENDER_CONCURRENCY, (fn) => fn());

    const [{ buildSeoFiles }, { buildLlmsFiles }] = await Promise.all([import("./seo"), import("./llms")]);
    const [seoCount, llmsCount] = await settle(buildSeoFiles(root, config, staticDir), buildLlmsFiles(root, config, staticDir));
    manifest.apiStatic = sortedPaths(manifest.apiStatic);
    manifest.redirects = sortedPaths(manifest.redirects);
    rendered += seoCount + llmsCount;

    // Static hosts never read the manifest: redirects become a page that forwards (any host)
    // and a _redirects file (Netlify, Cloudflare Pages).
    const redirects = Object.entries(manifest.redirects);
    if (exportOnly && redirects.length) {
      const esc = (u: string) => u.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      for (const [from, r] of redirects) {
        write(
          join(staticDir, htmlPath(from)),
          `<!doctype html><meta charset="utf-8"><title>Moved</title><meta http-equiv="refresh" content="0; url=${esc(r.location)}"><link rel="canonical" href="${esc(r.location)}"><p><a href="${esc(r.location)}">Moved here</a></p>\n`,
        );
      }
      appendFileSync(join(staticDir, "_redirects"), redirects.map(([from, r]) => `${from} ${r.location} ${r.status === 308 ? 301 : r.status === 307 ? 302 : r.status}`).join("\n") + "\n");
      console.log(`optz: ${redirects.length} redirect${redirects.length === 1 ? "" : "s"} as forwarding pages and _redirects:\n${redirects.map(([f, r]) => `  ${f} -> ${r.location} (${r.status})`).join("\n")}`);
    }
    const reuse = out !== final && existsSync(join(final, "static")) ? join(final, "static") : undefined;
    await precompress(staticDir, reuse);
    // ISR starts aging when the completed build can be published.
    manifest.builtAt = Date.now();
  }
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  if (out !== final) {
    const old = `${final}.old`;
    rmSync(old, { recursive: true, force: true });
    const previous = existsSync(final);
    if (previous) renameSync(final, old);
    try {
      renameSync(out, final);
    } catch (error) {
      if (previous && !existsSync(final)) renameSync(old, final);
      throw error;
    }
    rmSync(old, { recursive: true, force: true });
  }
  const ms = Math.round(performance.now() - t0);
  const extras = [
    Object.keys(actions).length && `${Object.values(actions).reduce((n, a) => n + a.exports.length, 0)} actions`,
    table.slots.length && `${table.slots.length} slots`,
    fonts.preload.length && `${fonts.preload.length} fonts`,
    mcpFiles.length &&
      `MCP ${Object.entries(mcpCounts)
        .filter(([, n]) => n)
        .map(([k, n]) => `${n} ${n === 1 ? k.slice(0, -1) : k}`)
        .join(", ")}`,
  ].filter(Boolean);
  console.log(
    `optz: built ${pages.length} pages, ${apis.length} API routes, ${Object.keys(islands).length} islands${extras.length ? ", " + extras.join(", ") : ""} (${config.client.mode}, ${config.client.runtime})${dev ? "" : `, pre-rendered ${rendered}`} in ${ms} ms`,
  );
  return manifest;
}

/** Pages pre-rendered concurrently. */
const PRERENDER_CONCURRENCY = Math.min(8, availableParallelism());

function sortedPaths<T>(entries: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.keys(entries).sort().map((key) => [key, entries[key]]));
}

async function bundle(entrypoints: string[], outdir: string, dev: boolean | undefined, plugins: BunPlugin[], reactFastRefresh = false, config?: ResolvedConfig) {
  const result = await Bun.build({
    reactFastRefresh,
    entrypoints,
    outdir,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: !dev,
    sourcemap: dev ? "inline" : "none",
    naming: { entry: "[name]-[hash].[ext]", chunk: "c-[hash].[ext]", asset: "[name]-[hash].[ext]" },
    define: {
      "process.env.NODE_ENV": codeLiteral(dev ? "development" : "production"),
      // <Image> in islands offers the same widths the optimizer produces.
      ...(config?.images?.sizes ? { "globalThis.__OPTZ_IMAGE_SIZES__": codeLiteral(config.images.sizes) } : {}),
    },
    plugins,
  });
  if (!result.success) throw new AggregateError(result.logs, "client build failed");
  return result;
}

// Bun reports output paths with the platform's separator. Match and relativize them with
// separator-agnostic helpers so Windows builds emit valid /assets URLs too.
const fileBase = (p: string) => p.split(/[/\\]/).pop()!;

export function entryUrls(result: Pick<Awaited<ReturnType<typeof Bun.build>>, "outputs">, assetsDir: string) {
  const entries = new Map<string, string>();
  for (const output of result.outputs) {
    if (output.kind !== "entry-point") continue;
    const filename = fileBase(output.path);
    const rel = (assetsDir.includes("\\") || output.path.includes("\\") ? win32.relative : relative)(assetsDir, output.path);
    entries.set(filename.slice(0, filename.lastIndexOf("-")), "/assets/" + rel.replaceAll("\\", "/"));
  }
  return (file: string): string => {
    const base = fileBase(file);
    const ext = extname(base);
    const url = entries.get(ext ? base.slice(0, -ext.length) : base);
    if (!url) throw new Error(`optz: client bundle did not emit an entry for ${file}`);
    return url;
  };
}
