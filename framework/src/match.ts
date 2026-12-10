// Route matching shared by the server and the browser runtime (no Node imports).
import type { Params } from "./types";

export type Segment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  /** [...name]: one or more segments */
  | { kind: "rest"; name: string }
  /** [[...name]]: zero or more segments (last only) */
  | { kind: "optional"; name: string };

const EMPTY_PARTS: readonly string[] = [];

/** Splits a pathname into non-empty segments in a single pass without intermediate filter arrays. */
export function splitPath(pathname: string): readonly string[] {
  const len = pathname.length;
  if (len === 0 || (len === 1 && pathname.charCodeAt(0) === 47)) return EMPTY_PARTS;
  const parts: string[] = [];
  let i = 0;
  while (i < len) {
    while (i < len && pathname.charCodeAt(i) === 47) i++;
    if (i >= len) break;
    const next = pathname.indexOf("/", i);
    if (next === -1) {
      parts.push(pathname.slice(i));
      break;
    }
    parts.push(pathname.slice(i, next));
    i = next + 1;
  }
  return parts;
}

/** decodeURIComponent that answers null for malformed input ("%", "%zz") instead of throwing. */
export function safeDecode(s: string): string | null {
  if (s.indexOf("%") === -1) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** Matches pre-split path segments against route segments without re-splitting. */
export function matchParts(segments: Segment[], parts: readonly string[]): Params | null {
  const segLen = segments.length;
  const partLen = parts.length;
  let params: Params | null = null;
  for (let i = 0; i < segLen; i++) {
    const s = segments[i];
    if (s.kind === "static") {
      if (i >= partLen || parts[i] !== s.value) return null;
    } else if (s.kind === "param") {
      if (i >= partLen) return null;
      const v = safeDecode(parts[i]);
      if (v === null) return null;
      (params ??= {})[s.name] = v;
    } else {
      // rest or optional
      if (i >= partLen) return s.kind === "optional" ? (params ?? {}) : null;
      if (i === partLen - 1) {
        const v = safeDecode(parts[i]);
        if (v === null) return null;
        (params ??= {})[s.name] = v;
        return params;
      }
      let joined = "";
      for (let j = i; j < partLen; j++) {
        const v = safeDecode(parts[j]);
        if (v === null) return null;
        joined = j === i ? v : joined + "/" + v;
      }
      (params ??= {})[s.name] = joined;
      return params;
    }
  }
  return partLen === segLen ? (params ?? {}) : null;
}

/** Matches a pathname against segments. Returns params or null (also for malformed escapes). */
export function matchSegments(segments: Segment[], pathname: string): Params | null {
  return matchParts(segments, splitPath(pathname));
}

export function matchRoute<R extends { segments: Segment[] }>(routes: R[], pathname: string): { route: R; params: Params } | null {
  const parts = splitPath(pathname);
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i];
    const params = matchParts(route.segments, parts);
    if (params) return { route, params };
  }
  return null;
}

/** Fills a pattern with params: "/blog/[slug]" + {slug:"x"} -> "/blog/x". */
export function fillPattern(segments: Segment[], params: Params): string {
  const out = segments.flatMap((s) => {
    if (s.kind === "static") return [s.value];
    const v = params[s.name];
    if (s.kind === "optional" && !v) return [];
    if (v === undefined) throw new Error(`missing param "${s.name}"`);
    return [s.kind === "param" ? encodeURIComponent(v) : v.split("/").map(encodeURIComponent).join("/")];
  });
  return "/" + out.join("/");
}

/** "/" -> "/_optz/data/index.json", "/blog/x" -> "/_optz/data/blog/x.json" */
export const dataPath = (pathname: string) => `/_optz/data${pathname === "/" ? "/index" : pathname.replace(/\/$/, "")}.json`;

/** Does `pathname` start inside `scope` (a folder's URL)? Params match anything. */
export function inScope(scope: Segment[], pathname: string): boolean {
  const parts = splitPath(pathname);
  for (let i = 0; i < scope.length; i++) {
    const s = scope[i];
    if (s.kind === "rest") return parts.length > i;
    if (s.kind === "optional") return true;
    if (parts[i] === undefined) return false;
    if (s.kind === "static" && safeDecode(parts[i]) !== s.value) return false;
  }
  return true;
}

/** "/blog/[slug]", "/docs/[...rest]", "/shop/[[...path]]" -> segments (route syntax, for config
 *  patterns: redirects, rewrites, headers and middleware matchers). */
export function compilePattern(pattern: string): Segment[] {
  return pattern
    .split("/")
    .filter(Boolean)
    .map((s): Segment => {
      let m = s.match(/^\[\[\.\.\.(\w+)\]\]$/);
      if (m) return { kind: "optional", name: m[1] };
      m = s.match(/^\[\.\.\.(\w+)\]$/);
      if (m) return { kind: "rest", name: m[1] };
      m = s.match(/^\[(\w+)\]$/);
      if (m) return { kind: "param", name: m[1] };
      return { kind: "static", value: s };
    });
}

/** Fills [name] and [...name] in a destination ("/new/[slug]", "https://x.dev/[...rest]") with
 *  params; single segments are escaped, catch-alls keep their slashes. */
export function fillDestination(dest: string, params: Params): string {
  return dest
    .replace(/\[\[?\.\.\.(\w+)\]?\]/g, (_m, k: string) => (params[k] ?? "").split("/").map(encodeURIComponent).join("/"))
    .replace(/\[(\w+)\]/g, (_m, k: string) => encodeURIComponent(params[k] ?? ""));
}


/** Strip boundary slashes in linear time, including for long untrusted paths. */
export function trimSlashes(path: string): string {
  let start = 0, end = path.length;
  while (start < end && path[start] === "/") start++;
  while (end > start && path[end - 1] === "/") end--;
  return path.slice(start, end);
}
