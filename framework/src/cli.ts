#!/usr/bin/env bun
// optz <command>
//   dev            develop with live reload (http://127.0.0.1:3001)
//   build          production build into dist/ (--compile: also a single executable,
//                  --target edge: also an edge worker, --target vercel [--out dir]: also a
//                  Vercel Build Output API directory, default .vercel/output,
//                  --target netlify [--out dir]: a Netlify deploy, default dist/netlify,
//                  --target cloudflare [--out dir]: a Pages project, default dist/cloudflare)
//   start          serve dist/ (PORT and HOST env vars override optz.config.ts)
//   export         static site in dist/static for any static host (no server features)
//   check          generate route types and type-check the project (tsc)
//   nginx [dir] [--tls certdir] [--server-name host]   print an nginx config (dir: where dist/ is deployed; --tls: HTTPS
//                  with fullchain.pem/privkey.pem from certdir)
//   create <dir>   start a new app
//   mcp            an MCP server (stdio) with this project's tools, for coding agents
//   agents [--only claude,codex,cursor,vscode,gemini]   write AGENTS.md, skills and MCP configs
import { existsSync, watch } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Subprocess } from "bun";
import { needsProductionRespawn } from "./jsx-mode";
import { resolveConfig, type Config, type ResolvedConfig } from "./types";

const root = process.cwd();
const [cmd, ...args] = process.argv.slice(2);
// Bun chooses the JSX transform at startup. React must see the same mode as the transpiler.
// For `start`, when tsconfig pins "jsx": "react-jsx" the transform is already the production
// one, so this process serves directly; otherwise it re-runs itself with NODE_ENV=production.
if (needsProductionRespawn(cmd, process.env, root)) {
  const child = Bun.spawn([process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    cwd: root,
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, NODE_ENV: "production" },
  });
  process.once("SIGINT", () => child.kill("SIGINT"));
  process.once("SIGTERM", () => child.kill("SIGTERM"));
  process.exit(await child.exited);
}
// React picks its production build from NODE_ENV; `optz start` and `build` must never run the
// development one (several times slower, and noisy).
if (cmd !== "dev" && cmd !== "__dev-child" && cmd !== "mcp" && cmd !== "env") process.env.NODE_ENV ??= "production";
else process.env.NODE_ENV ??= "development";

if (cmd === "env") {
  try { const { environmentCommand } = await import("./env-cli"); process.exit(await environmentCommand(root, args)); }
  catch (error) { console.error(error instanceof Error ? error.message : "Environment command failed"); process.exit(1); }
}
if (["dev", "__dev-child", "build", "start", "export", "check"].includes(cmd) && existsSync(join(root, "optz.env.json"))) {
  try { const { prepareEnvironment } = await import("./env-cli"); await prepareEnvironment(root, cmd, args); }
  catch (error) { console.error(error instanceof Error ? error.message : "Environment setup failed"); process.exit(1); }
}

async function loadConfig(): Promise<ResolvedConfig> {
  for (const f of ["optz.config.ts", "optz.config.js"]) {
    if (existsSync(join(root, f))) return resolveConfig(((await import(join(root, f))).default ?? {}) as Config);
  }
  return resolveConfig({});
}

function flagValue(list: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  const eq = list.find((a) => a.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const idx = list.indexOf(`--${name}`);
  if (idx >= 0 && list[idx + 1] && !list[idx + 1].startsWith("--")) return list[idx + 1];
  return undefined;
}

switch (cmd) {
  case "build": {
    const { build } = await import("./build");
    const config = await loadConfig();
    const manifest = await build({ root, config });
    const target = flagValue(args, "target");
    if (args.includes("--compile") || target === "edge") {
      const { buildServerBundle } = await import("./server-bundle");
      if (args.includes("--compile")) await buildServerBundle({ root, config, manifest, target: "bun" });
      if (target === "edge") await buildServerBundle({ root, config, manifest, target: "edge" });
    }
    if (target === "vercel") {
      const { buildVercel } = await import("./vercel");
      const r = await buildVercel({ root, config, manifest, outDir: flagValue(args, "out") });
      console.log(`optz: vercel output in ${relative(root, r.outDir) || "."} (${r.pages} pages, ${r.prerenderedApis} prerendered APIs, ${r.functionModules} function modules${r.catchAll ? ", other paths to the function" : ""})`);
    } else if (target === "netlify") {
      const { buildNetlify } = await import("./netlify");
      const out = flagValue(args, "out");
      await buildNetlify({ root, config, manifest, outDir: out ? resolve(root, out) : undefined });
    } else if (target === "cloudflare") {
      const { buildCloudflare } = await import("./cloudflare");
      const out = flagValue(args, "out");
      await buildCloudflare({ root, config, manifest, outDir: out ? resolve(root, out) : undefined });
    } else if (target && target !== "edge") {
      console.error(`optz: unknown build target "${target}" (edge, vercel, netlify or cloudflare)`);
      process.exit(1);
    }
    break;
  }
  case "export": {
    const { build } = await import("./build");
    const m = await build({ root, config: await loadConfig(), exportOnly: true });
    const shells = m.routes.filter((r) => r.shell);
    console.log(`optz: static site in ${join(root, "dist/static")}`);
    if (shells.length) {
      console.log("Client-rendered routes need a rewrite on the static host, e.g. nginx:");
      for (const r of shells) {
        const re = r.segments.map((s) => (s.kind === "static" ? s.value : s.kind === "param" ? "[^/]+" : ".+")).join("/");
        console.log(`  location ~ ^/${re}$ { try_files ${r.shell} =404; }`);
      }
    }
    break;
  }
  case "start": {
    const { serveCluster } = await import("./server");
    const { nativeStaticMode, resolveWorkerCount } = await import("./workers");
    if (!existsSync(join(root, "dist/manifest.json"))) {
      console.error("optz: no build found. Run `optz build` first.");
      process.exit(1);
    }
    const config = await loadConfig();
    const workers = resolveWorkerCount(flagValue(args, "workers") ?? process.env.OPTZ_WORKERS ?? config.server.workers);
    const rawNative = flagValue(args, "native-static") ?? (args.includes("--native-static") ? "all" : process.env.OPTZ_NATIVE_STATIC);
    config.server.nativeStatic = nativeStaticMode(rawNative) ?? config.server.nativeStatic;
    await serveCluster({ root, config, workers });
    break;
  }
  case "__start-worker": {
    const { serve } = await import("./server");
    const { nativeStaticMode } = await import("./workers");
    const config = await loadConfig();
    config.server.nativeStatic = nativeStaticMode(process.env.OPTZ_NATIVE_STATIC) ?? config.server.nativeStatic;
    await serve({ root, config, reusePort: process.env.OPTZ_REUSE_PORT === "1" });
    break;
  }
  case "check": {
    const { writeTypes } = await import("./codegen");
    const { scanApi, scanRoutes } = await import("./routes");
    const config = await loadConfig();
    writeTypes(root, scanRoutes(join(root, "app/routes")).routes, config.features.api ? scanApi(join(root, "app/api")) : []);
    const { resolvePeer } = await import("./build");
    const tsPkg = resolvePeer("typescript/package.json", root, "optz check", "typescript");
    const tsc = join(tsPkg, "..", (JSON.parse(await Bun.file(tsPkg).text()) as { bin: { tsc: string } }).bin.tsc);
    const p = Bun.spawnSync([process.execPath, tsc, "--noEmit", "-p", "tsconfig.json"], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
    if (p.exitCode === 0) console.log("optz: types ok");
    process.exit(p.exitCode ?? 1);
  }
  case "nginx": {
    const { nginxConfig } = await import("./nginx");
    const certDir = flagValue(args, "tls");
    const positional = args.filter((a, i) => !a.startsWith("--") && !["--tls", "--server-name", "--upstream-ca", "--workers", "--platform"].includes(args[i - 1] ?? ""));
    const rawWorkers = flagValue(args, "workers");
    const hasMiddleware = ["ts", "tsx", "js"].some((e) => existsSync(join(root, `app/middleware.${e}`)));
    process.stdout.write(
      nginxConfig(await loadConfig(), {
        distDir: positional[0] ?? join(root, "dist"),
        tls: certDir ? { certDir } : undefined,
        serverName: flagValue(args, "server-name"),
        hasMiddleware,
        upstreamCaFile: flagValue(args, "upstream-ca"),
        // "auto" means every core, as for `optz start --workers auto`.
        workers: rawWorkers ? (await import("./workers")).resolveWorkerCount(rawWorkers) : undefined,
        // The server's platform (linux, darwin, win32), not this machine's. Default linux.
        platform: flagValue(args, "platform"),
      }),
    );
    break;
  }
  case "__dev-child": {
    const { build } = await import("./build");
    const { serve } = await import("./server");
    const config = await loadConfig();
    const port = Number(process.env.PORT ?? config.port ?? 3001);
    try {
      await build({ root, config, dev: true });
    } catch (e) {
      console.error("optz: build failed:\n", e);
      // The browser shows the error until the next save rebuilds.
      const [{ serveBuildError }, { toOverlayError }] = await Promise.all([import("./dev"), import("./dev-overlay")]);
      const server = serveBuildError(toOverlayError(e, root, "build"), { port, hostname: process.env.HOST ?? config.hostname ?? "127.0.0.1" });
      console.log(`optz: showing the build error on http://${server.hostname}:${server.port}`);
      break;
    }
    await serve({ root, config, dev: true, port });
    break;
  }
  case "dev": {
    // The child builds and serves; any change restarts it. Browsers reconnect and reload.
    let child: Subprocess | null = null;
    const spawn = () => {
      child = Bun.spawn([process.execPath, import.meta.path, "__dev-child"], { cwd: root, stdio: ["inherit", "inherit", "inherit"], env: process.env });
    };
    spawn();
    let timer: Timer | undefined;
    const ignored = /(^|[/\\])(node_modules|dist|\.optz|\.git|\.data|target)([/\\]|$)/;
    watch(root, { recursive: true }, (_e, file) => {
      if (!file || ignored.test(file)) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        console.log(`optz: ${file} changed, restarting`);
        child?.kill();
        await child?.exited;
        spawn();
      }, 80);
    });
    process.on("SIGINT", () => {
      child?.kill();
      process.exit(0);
    });
    break;
  }
  case "mcp": {
    const { serveAgentMcp } = await import("./agents");
    await serveAgentMcp(root, loadConfig);
    break;
  }
  case "agents": {
    const { AGENT_CLIENTS, writeAgentFiles } = await import("./agents");
    const only = flagValue(args, "only");
    const clients = only ? (only.split(",").map((c) => c.trim()) as typeof AGENT_CLIENTS) : AGENT_CLIENTS;
    const bad = clients.filter((c) => !AGENT_CLIENTS.includes(c));
    if (bad.length) {
      console.error(`optz: unknown client ${bad.join(", ")} (known: ${AGENT_CLIENTS.join(", ")})`);
      process.exit(2);
    }
    writeAgentFiles(root, clients);
    break;
  }
  case "create": {
    const { create } = await import("./create");
    const dir = args[0];
    if (!dir) {
      console.error("usage: optz create <dir>");
      process.exit(2);
    }
    const template = flagValue(args, "template") ?? "basic";
    if (template !== "basic" && template !== "fullstack") throw new Error("Unknown template; use basic or fullstack");
    create(resolve(dir), template);
    break;
  }
  default:
    console.log(`optz: a small, fast React framework for Bun

  optz dev            develop with live reload
  optz build          production build into dist/
                      --compile       also dist/server, a single executable
                      --target edge   also dist/edge/worker.js (Workers, Deno, Vercel Edge)
                      --target netlify  also dist/netlify, a Netlify deploy (--out <dir>)
                      --target cloudflare  also dist/cloudflare, a Cloudflare Pages project (--out <dir>)
  optz start          serve the build (PORT/HOST env vars override optz.config.ts)
                      --workers N|auto       run N worker processes (SO_REUSEPORT on Linux)
                      --native-static [all|auto|false]  Bun static route dispatch mode
  optz export         static site in dist/static (no server features)
  optz check          generate route types and type-check (tsc)
  optz nginx [dir] [--tls certdir] [--upstream-ca file] [--workers N|auto] [--platform linux|darwin|win32]
                      print an nginx config (dir: deployed dist/ path; --platform: the server's OS,
                      default linux, where workers share one port)
  optz create <dir>   start a new app
  optz mcp            MCP server (stdio) with this project's tools, for coding agents
  optz agents         write AGENTS.md, agent skills and MCP configs for Claude Code,
                      Codex, Cursor, VS Code and Gemini CLI (--only claude,codex,...)
  optz env            environment contracts and first-class Doppler workflow (env help)`);
    if (cmd) process.exit(2);
}
