import { readFileSnapshot } from "./file-io";
// `optz start` (and the dev server): the request handler (handler.ts) on Bun.serve, with
// static files loaded from dist/static into memory and Bun's native hashing and compression.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { brotliCompressSync, constants as zc, createBrotliCompress, createGzip } from "node:zlib";
import { createApp, middlewareFrom, type Platform } from "./handler";
import { outDirFor, parseManifest, type Manifest } from "./manifest";
import { registerIslandLoader } from "./plugin";
import { cacheFor, typeOf, type StaticEntry } from "./static";
import type { Middleware, ResolvedConfig } from "./types";
import { linkWorkerRevalidation, resolveWorkerCount, startWorkers } from "./workers";

export { resolveWorkerCount };

/** Files above this size (and without compressed copies) stay on disk. */
export const MEMORY_FILE_LIMIT = 1 << 20;
const EMPTY = new Uint8Array(0);

export function loadStatic(dir: string): Map<string, StaticEntry> {
  const map = new Map<string, StaticEntry>();
  const walk = (d: string) => {
    const dirents = readdirSync(d, { withFileTypes: true });
    const names = new Set<string>();
    for (let i = 0; i < dirents.length; i++) {
      if (!dirents[i].isDirectory()) names.add(dirents[i].name);
    }
    for (let i = 0; i < dirents.length; i++) {
      const e = dirents[i];
      const f = join(d, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && statSync(f).isDirectory())) {
        walk(f);
        continue;
      }
      if (e.name.endsWith(".gz") || e.name.endsWith(".br")) continue;
      const url = "/" + relative(dir, f).split("\\").join("/");
      const hasCompressed = names.has(`${e.name}.br`) || names.has(`${e.name}.gz`);
      if (!hasCompressed) {
        // Large files (video, archives, big images) are served from disk: holding them in
        // memory costs their size per process, and Bun sends them with sendfile anyway.
        const { size, mtimeMs } = statSync(f);
        if (size > MEMORY_FILE_LIMIT) {
          map.set(url, { body: EMPTY, file: Bun.file(f), type: typeOf(f), etag: `"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`, cache: cacheFor(url) });
          continue;
        }
      }
      const body = readFileSnapshot(f).body;
      map.set(url, {
        body,
        br: names.has(`${e.name}.br`) ? readFileSync(`${f}.br`) : undefined,
        gz: names.has(`${e.name}.gz`) ? readFileSync(`${f}.gz`) : undefined,
        type: typeOf(f),
        etag: `"${Bun.hash(body).toString(36)}"`,
        cache: cacheFor(url),
      });
    }
  };
  if (existsSync(dir)) walk(dir);
  return map;
}

export function bunPlatform(root: string, config: ResolvedConfig): Platform {
  return {
    load: (f) => import(join(root, f)),
    hash: (b) => Bun.hash(b).toString(36),
    gzip: (b) => Bun.gzipSync(b as Uint8Array<ArrayBuffer>, { level: 6 }),
    // Quality 5: fast enough per response, and still smaller than gzip.
    brotli: (b) => brotliCompressSync(b, { params: { [zc.BROTLI_PARAM_QUALITY]: 5 } }),
    devErrorPage: async (error, build) => {
      const { overlayPage, toOverlayError } = await import("./dev-overlay");
      return new Response(overlayPage(toOverlayError(error, root, "render"), build), { status: 500, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    },
    images: async (req, url, files) => (await import("./image")).handleImage(req, url, { root, config, files }),
    og: async (mod, props) => (await import("./og")).renderOg(root, mod as never, props),
    compressStream,
  };
}

/** zlib behind a ReadableStream. Chunks that arrive together (React writes many small ones in
 *  one go) are compressed as one block; the compressor is flushed only when the source has
 *  nothing more ready, so Suspense fallbacks and streamed sections still reach the browser
 *  as soon as React writes them, without paying a flush per tiny chunk (or per 64 KB). */
export function compressStream(body: ReadableStream<Uint8Array>, encoding: "br" | "gzip"): ReadableStream<Uint8Array> {
  const z = encoding === "br" ? createBrotliCompress({ params: { [zc.BROTLI_PARAM_QUALITY]: 4, [zc.BROTLI_PARAM_LGWIN]: 18 } }) : createGzip({ level: 6 });
  const flush = encoding === "br" ? zc.BROTLI_OPERATION_FLUSH : zc.Z_SYNC_FLUSH;
  const reader = body.getReader();
  const IDLE = Symbol("idle");
  const idle = () => new Promise<typeof IDLE>((resolve) => setImmediate(resolve, IDLE));
  let pending: ReturnType<typeof reader.read> | undefined;
  let done = false;
  const fail = (controller: ReadableStreamDefaultController<Uint8Array>, error: unknown) => {
    if (!done) { done = true; controller.error(error); }
    z.destroy();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      z.on("data", (chunk: Buffer) => { if (!done) controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)); });
      z.on("error", (error) => fail(controller, error));
      z.on("end", () => { if (!done) { done = true; controller.close(); } });
    },
    async pull(controller) {
      try {
        let next = await (pending ?? reader.read());
        pending = undefined;
        // At most 64 KB per block, so a source that never pauses can't grow the buffer.
        for (let written = 0; ; ) {
          if (next.done) { z.end(); return; }
          z.write(next.value);
          written += next.value.byteLength;
          pending = reader.read();
          if (written >= 65536) break;
          const ready = await Promise.race([pending, idle()]);
          if (ready === IDLE) break;
          pending = undefined;
          next = ready;
        }
        await new Promise<void>((resolve) => z.flush(flush, () => resolve()));
      } catch (error) {
        fail(controller, error);
      }
    },
    cancel(reason) {
      done = true;
      z.destroy();
      return reader.cancel(reason);
    },
  });
}

export async function loadMiddleware(root: string, config: ResolvedConfig): Promise<Middleware[]> {
  if (!config.features.middleware) return [];
  for (const f of ["app/middleware.ts", "app/middleware.tsx", "app/middleware.js"]) {
    if (!existsSync(join(root, f))) continue;
    return middlewareFrom((await import(join(root, f))) as Parameters<typeof middlewareFrom>[0]);
  }
  return [];
}

export interface ServeOptions {
  root: string;
  config: ResolvedConfig;
  dev?: boolean;
  port?: number;
  hostname?: string;
  reusePort?: boolean;
}

export async function serve({ root, config, dev, port, hostname, reusePort }: ServeOptions) {
  const out = outDirFor(root, dev);
  const manifest: Manifest = parseManifest(readFileSync(join(out, "manifest.json"), "utf8"));
  if (manifest.mode === "islands") registerIslandLoader(root);
  const files = loadStatic(join(out, "static"));
  // after(), waitUntil() and ISR regenerations, so a shutdown can wait for them.
  const background = backgroundWork();
  const app = await createApp({ manifest, config, files, platform: bunPlatform(root, config), middleware: await loadMiddleware(root, config), dev, waitUntil: dev ? undefined : background.platform.waitUntil });
  const dv = dev ? await import("./dev") : null;
  const fetch = dv
    ? (req: Request) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/_optz/dev/")) return dv.devRequest(req, path, app.cache, manifest);
        return app.fetchSync(req);
      }
    : (req: Request) => app.fetchSync(req);

  const server = Bun.serve({
    port: port ?? Number(process.env.PORT ?? config.port ?? 3001),
    hostname: hostname ?? process.env.HOST ?? config.hostname ?? "127.0.0.1",
    development: dev ?? false,
    idleTimeout: config.server.idleTimeout,
    maxRequestBodySize: config.server.maxRequestBodySize,
    reusePort,
    routes: app.nativeRoutes,
    fetch,
  });
  if (!dev) {
    linkWorkerRevalidation(app);
    onShutdownSignal(() => drain(server, background, config.server.shutdownTimeout * 1000));
  }

  const feats = Object.entries(config.features).filter(([, value]) => value).map(([key]) => key).join(", ");
  const nativeCount = Object.keys(app.nativeRoutes ?? {}).length;
  const nativeTag = nativeCount ? `, ${nativeCount} native routes` : "";
  const workerTag = process.env.OPTZ_WORKER_ID ? ` [worker ${process.env.OPTZ_WORKER_ID}]` : "";
  console.log(`optz: ${dev ? "dev server" : "serving"}${workerTag} on http://${server.hostname}:${server.port} (${files.size} files in memory${nativeTag}, ${manifest.routes.length} routes, ${manifest.mode}; features: ${feats})`);
  return { server, cache: app.cache, app };
}

export interface BackgroundWork {
  /** The app's default waitUntil(): background work registers here. */
  platform: { waitUntil(p: Promise<unknown>): void };
  pending: Set<Promise<unknown>>;
}

export function backgroundWork(): BackgroundWork {
  const pending = new Set<Promise<unknown>>();
  return {
    pending,
    platform: {
      waitUntil(p) {
        const tracked = p.then(() => {}, () => {}).finally(() => pending.delete(tracked));
        pending.add(tracked);
      },
    },
  };
}

/** Stops taking connections, then waits for requests in flight and background work, up to
 *  `timeoutMs`. Connections still open after that are closed. */
export async function drain(server: { stop(closeActiveConnections?: boolean): Promise<void> | void; pendingRequests: number }, background: BackgroundWork, timeoutMs: number): Promise<"drained" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(resolve, timeoutMs, "timeout"); });
  const settled = (async () => {
    await server.stop(false);
    // Background work can start more (an after() that revalidates): wait until none is left.
    while (background.pending.size) await Promise.all([...background.pending]);
    return "drained" as const;
  })();
  const result = await Promise.race([settled, timeout]);
  clearTimeout(timer);
  if (result === "timeout") void server.stop(true);
  return result;
}

/** SIGTERM/SIGINT: run `shutdown` once and exit; a second signal exits at once. */
function onShutdownSignal(shutdown: () => Promise<"drained" | "timeout">) {
  let stopping = false;
  const handler = (signal: NodeJS.Signals) => {
    if (stopping) process.exit(1);
    stopping = true;
    const worker = process.env.OPTZ_WORKER_ID ? ` [worker ${process.env.OPTZ_WORKER_ID}]` : "";
    console.log(`optz: ${signal}${worker}, finishing requests in flight`);
    void shutdown().then((result) => {
      if (result === "timeout") console.error(`optz${worker}: shutdown timed out; closing what was still open`);
      process.exit(0);
    });
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
}

export interface ServeClusterOptions {
  root: string;
  config: ResolvedConfig;
  workers?: number | "auto";
  port?: number;
  hostname?: string;
}

export async function serveCluster({ root, config, workers, port, hostname }: ServeClusterOptions) {
  const count = resolveWorkerCount(workers ?? config.server.workers);
  if (count <= 1) {
    const single = await serve({ root, config, port, hostname });
    return {
      workers: 1,
      ports: [single.server.port],
      stop: () => single.server.stop(true),
    };
  }
  return startWorkers({
    command: [process.execPath, join(import.meta.dir, "cli.ts"), "__start-worker"],
    cwd: root,
    count,
    port: port ?? Number(process.env.PORT ?? config.port ?? 3001),
    host: hostname ?? process.env.HOST ?? config.hostname ?? "127.0.0.1",
    nativeStatic: config.server.nativeStatic,
    shutdownTimeoutMs: config.server.shutdownTimeout * 1000,
  });
}
