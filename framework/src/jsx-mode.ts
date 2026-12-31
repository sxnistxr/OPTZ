import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Bun picks its JSX transform when the process starts: `jsxDEV` unless NODE_ENV is
 *  "production" or the project's tsconfig pins `"jsx": "react-jsx"`. React's production build
 *  has no `jsxDEV`, so `optz build`, `export` and `start` (which import app files at runtime)
 *  need the production transform. When tsconfig already pins it, setting NODE_ENV in-process is
 *  enough for `start` and no second process stays alive next to the server. `build` and
 *  `export` are short-lived and also drive Bun.build, so they keep the re-run. */
export function pinsProductionJsx(root: string): boolean {
  let text: string;
  try { text = readFileSync(join(root, "tsconfig.json"), "utf8"); }
  catch { return false; }
  // Comments aside, a tsconfig is JSON. Strings are kept whole so "//" inside them survives.
  const json = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, str: string | undefined) => str ?? "");
  try {
    const parsed = JSON.parse(json.replace(/,(\s*[}\]])/g, "$1")) as { compilerOptions?: { jsx?: unknown } };
    return parsed.compilerOptions?.jsx === "react-jsx";
  } catch {
    return false;
  }
}

/** Whether `cmd` must re-run itself with NODE_ENV=production to get the production transform. */
export function needsProductionRespawn(cmd: string | undefined, env: Record<string, string | undefined>, root: string): boolean {
  if (cmd !== "build" && cmd !== "export" && cmd !== "start") return false;
  if (env.NODE_ENV !== undefined) return false;
  return cmd !== "start" || !pinsProductionJsx(root);
}
