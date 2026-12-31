// The dev error overlay: build and render errors shown in the browser (file, line, a few lines
// of source and the stack) instead of only in the terminal. Dev only; production keeps its
// plain "Internal server error".
//   - A failed build: the dev server answers pages with the overlay and tells open pages over
//     /_optz/dev/events, so they show it on top of what they had (no state lost).
//   - A render or loader error: the 500 page is the overlay.
// The page reloads or updates by itself once the next build succeeds.
import { readFileSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

export interface OverlayError {
  kind: "build" | "render";
  message: string;
  /** Project-relative file, line and column of the first frame in the app's own code. */
  file?: string;
  line?: number;
  column?: number;
  /** A few lines around `line`, each with its number. */
  frame?: Array<{ line: number; text: string }>;
  stack?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function sourceFrame(file: string, line: number): Array<{ line: number; text: string }> | undefined {
  try {
    const lines = readFileSync(file, "utf8").split("\n");
    const from = Math.max(1, line - 3), to = Math.min(lines.length, line + 3);
    return Array.from({ length: to - from + 1 }, (_, i) => ({ line: from + i, text: lines[from + i - 1] }));
  } catch {
    return undefined;
  }
}

/** The first stack frame inside the project (not node_modules, not optz itself). */
function appFrame(stack: string, root: string): { file: string; line: number; column: number } | undefined {
  for (const m of stack.matchAll(/(?:\(|at |@)((?:[A-Za-z]:)?[^\s():]+):(\d+):(\d+)/g)) {
    const file = m[1].replace(/^file:\/\//, "");
    if (!isAbsolute(file) || /[/\\]node_modules[/\\]/.test(file) || file.startsWith(import.meta.dir)) continue;
    if (relative(root, file).startsWith("..")) continue;
    return { file, line: Number(m[2]), column: Number(m[3]) };
  }
  return undefined;
}

interface BuildLog { message?: string; position?: { file?: string; line?: number; column?: number } | null }

/** Turns a build error (Bun's AggregateError of build logs) or a thrown render error into
 *  what the overlay shows. */
/** Plugins (islands, server code stripping) transform a file before Bun parses it, so a syntax
 *  error's position can point into the transformed code. Parsing the original file again gives
 *  the line the developer wrote. */
function originalPosition(file: string): { line: number; column: number } | undefined {
  const loader = /\.(tsx|ts|jsx|js|mjs)$/.exec(file)?.[1];
  if (!loader || typeof Bun === "undefined") return undefined;
  try {
    new Bun.Transpiler({ loader: loader === "mjs" ? "js" : (loader as "tsx" | "ts" | "jsx" | "js") }).transformSync(readFileSync(file, "utf8"));
  } catch (error) {
    const pos = (error as BuildLog)?.position;
    if (pos?.line) return { line: pos.line, column: pos.column ?? 0 };
  }
  return undefined;
}

export function toOverlayError(e: unknown, root: string, kind: OverlayError["kind"]): OverlayError {
  // Bun throws a single BuildMessage, or an AggregateError of them from Bun.build.
  const logs = (e as BuildLog)?.position ? [e as BuildLog] : (e as { errors?: BuildLog[]; logs?: BuildLog[] })?.errors ?? (e as { logs?: BuildLog[] })?.logs;
  const first = Array.isArray(logs) ? logs.find((l) => l?.position?.file) ?? logs[0] : undefined;
  const error = e instanceof Error ? e : new Error(String((e as BuildLog)?.message ?? e));
  const message = first?.message ?? error.message ?? String(e);
  const stack = error.stack ?? "";
  const pos = first?.position;
  const at = pos?.file
    ? { file: pos.file, ...(originalPosition(pos.file) ?? { line: pos.line ?? 1, column: pos.column ?? 0 }) }
    : appFrame(stack, root);
  return {
    kind,
    message,
    stack: first ? undefined : stack,
    ...(at ? { file: relative(root, at.file) || at.file, line: at.line, column: at.column, frame: sourceFrame(isAbsolute(at.file) ? at.file : `${root}/${at.file}`, at.line) } : {}),
  };
}

const STYLE = `:host,.optz-overlay{all:initial}.optz-overlay{position:fixed;inset:0;z-index:2147483647;background:rgba(10,10,12,.86);color:#eee;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:auto;padding:4vh 4vw;box-sizing:border-box}
.optz-overlay .box{max-width:960px;margin:0 auto;background:#18181b;border-top:4px solid #ef4444;border-radius:6px;padding:20px 24px;box-shadow:0 12px 40px rgba(0,0,0,.5)}
.optz-overlay .kind{color:#f87171;font-weight:700;text-transform:uppercase;letter-spacing:.05em;font-size:12px}
.optz-overlay .msg{white-space:pre-wrap;font-size:16px;margin:8px 0 12px;color:#fca5a5}
.optz-overlay .file{color:#93c5fd;margin-bottom:8px}
.optz-overlay pre{margin:0;padding:12px;background:#0b0b0d;border-radius:4px;overflow:auto}
.optz-overlay .hl{background:rgba(239,68,68,.25);display:block}
.optz-overlay .stack{color:#a1a1aa;margin-top:12px;white-space:pre-wrap;font-size:12px}
.optz-overlay .tip{color:#71717a;margin-top:16px;font-size:12px}`;

/** The overlay's markup, shared by the server-rendered error page and the in-page overlay. */
export function overlayMarkup(e: OverlayError): string {
  const frame = e.frame
    ? `<pre>${e.frame.map((l) => {
        const text = `${String(l.line).padStart(4)} | ${esc(l.text)}`;
        return l.line === e.line ? `<span class="hl">${text}</span>` : `${text}\n`;
      }).join("")}</pre>`
    : "";
  return `<div class="optz-overlay" role="alertdialog" aria-label="Error"><div class="box">
<div class="kind">${e.kind === "build" ? "Build failed" : "Server error"}</div>
<div class="msg">${esc(e.message)}</div>
${e.file ? `<div class="file">${esc(e.file)}${e.line ? `:${e.line}${e.column ? `:${e.column}` : ""}` : ""}</div>` : ""}
${frame}
${e.stack ? `<div class="stack">${esc(e.stack)}</div>` : ""}
<div class="tip">Fix the file and save: the page updates by itself. Dev only.</div>
</div></div>`;
}

/** A whole error page for the dev server, which reconnects and reloads once the next build is
 *  up. `build` is the build that rendered it (none when the build failed). */
export function overlayPage(e: OverlayError, build?: number): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${e.kind === "build" ? "Build failed" : "Error"}</title>
<style>${STYLE}</style><script type="module" src="/_optz/dev/overlay.js"></script></head>
<body data-optz-build="${build ?? ""}">${overlayMarkup(e)}</body></html>`;
}

/** /_optz/dev/overlay.js: keeps an error page live (an external file, so strict CSPs allow it). */
export const OVERLAY_PAGE_SCRIPT = `const shown = document.body.dataset.optzBuild;
const open = () => {
  const es = new EventSource("/_optz/dev/events");
  es.addEventListener("hello", (e) => { if (String(JSON.parse(e.data).build) !== shown) location.reload(); });
  es.addEventListener("reload", () => location.reload());
  es.onerror = () => { es.close(); setTimeout(open, 250); };
};
open();
`;

export const OVERLAY_STYLE = STYLE;
