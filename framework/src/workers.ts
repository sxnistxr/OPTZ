import type { Subprocess } from "bun";
import { availableParallelism } from "node:os";
import type { App } from "./handler";
import type { RevalidationChange } from "./types";

export function resolveWorkerCount(value: number | string | undefined): number {
  if (value === "auto") return availableParallelism();
  const count = Number(value);
  if (!Number.isFinite(count) || count < 1) return 1;
  if (count > 1024) throw new RangeError("optz: worker count must be at most 1024");
  return Math.floor(count);
}

export function nativeStaticMode(value: string | undefined): "auto" | "all" | false | undefined {
  if (value === "false") return false;
  if (value === "auto" || value === "all") return value;
}

export const sharesWorkerPort = process.platform === "linux";

function isRevalidation(message: unknown): message is { type: "revalidate"; change: RevalidationChange } {
  if (!message || typeof message !== "object" || !("type" in message) || message.type !== "revalidate" || !("change" in message)) return false;
  const change = message.change as Partial<RevalidationChange> | undefined;
  return !!change && Array.isArray(change.paths) && Array.isArray(change.tags);
}

/** Hook an application up to its supervisor's revalidation broadcast. */
export function linkWorkerRevalidation(app: App): void {
  if (!process.env.OPTZ_WORKER_ID || typeof process.send !== "function") return;
  app.setRevalidationListener((change) => {
    try { process.send?.({ type: "revalidate", change }); } catch {}
  });
  process.on("message", (message: unknown) => {
    if (isRevalidation(message)) app.applyRevalidation(message.change);
  });
}

interface WorkerOptions {
  command: string[];
  cwd?: string;
  count: number;
  port: number;
  host: string;
  nativeStatic: "auto" | "all" | false;
  /** How long workers get to finish after SIGTERM before they're killed. Default 10 s. */
  shutdownTimeoutMs?: number;
}

/** Supervise the CLI and standalone server workers with the same port and restart rules. */
export function startWorkers({ command, cwd, count, port, host, nativeStatic, shutdownTimeoutMs = 10_000 }: WorkerOptions) {
  const lastPort = sharesWorkerPort ? port : port + count - 1;
  if (!Number.isInteger(port) || port < 1 || lastPort > 65535) {
    throw new RangeError("optz: workers require a fixed port, and all worker ports must be between 1 and 65535");
  }
  const ports = Array.from({ length: count }, (_, i) => sharesWorkerPort ? port : port + i);
  const children = new Map<number, Subprocess>();
  const restarts = new Set<ReturnType<typeof setTimeout>>();
  let stopping = false;

  const stop = () => {
    if (stopping) return;
    stopping = true;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    for (const restart of restarts) clearTimeout(restart);
    restarts.clear();
    // SIGTERM lets each worker finish its requests; one still running after the timeout is killed.
    const running = [...children.values()];
    for (const child of running) {
      try { child.kill("SIGTERM"); } catch {}
    }
    children.clear();
    if (running.length) {
      const force = setTimeout(() => { for (const child of running) { try { child.kill("SIGKILL"); } catch {} } }, shutdownTimeoutMs + 2000);
      force.unref?.();
      void Promise.all(running.map((child) => child.exited)).then(() => clearTimeout(force));
    }
  };

  const spawn = (index: number, delay = 200) => {
    const started = Date.now();
    const child = Bun.spawn(command, {
      cwd,
      stdio: ["inherit", "inherit", "inherit"],
      env: {
        ...process.env,
        NODE_ENV: process.env.NODE_ENV ?? "production",
        PORT: String(ports[index]),
        HOST: host,
        OPTZ_WORKER_ID: String(index + 1),
        OPTZ_REUSE_PORT: sharesWorkerPort ? "1" : "0",
        OPTZ_NATIVE_STATIC: String(nativeStatic),
      },
      ipc(message: unknown) {
        if (!isRevalidation(message)) return;
        for (const [other, peer] of children) {
          if (other !== index) {
            try { peer.send(message); } catch {}
          }
        }
      },
    });
    children.set(index, child);
    void child.exited.then((code) => {
      if (stopping) return;
      children.delete(index);
      const backoff = Date.now() - started >= 30_000 ? 200 : delay;
      console.error(`optz: worker ${index + 1} exited with code ${code}; restarting in ${backoff}ms`);
      const timer = setTimeout(() => {
        restarts.delete(timer);
        try { spawn(index, Math.min(backoff * 2, 5000)); }
        catch (error) { stop(); console.error(error); process.exitCode = 1; }
      }, backoff);
      restarts.add(timer);
    });
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    for (let i = 0; i < count; i++) spawn(i);
  } catch (error) {
    stop();
    throw error;
  }
  const portRange = sharesWorkerPort ? `${port} (SO_REUSEPORT)` : `${port}..${lastPort}`;
  console.log(`optz: starting ${count} workers on http://${host}:${portRange}`);
  return { workers: count, ports, stop };
}
