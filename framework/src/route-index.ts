// Immutable route index. Earlier matching entries retain precedence.
import { matchParts, splitPath, type Segment } from "./match";
import type { Params } from "./types";

export function createRouteMatcher<R extends { segments: Segment[] }>(routes: readonly R[]) {
  type Candidate = { route: R; order: number; fixedLength?: number };
  const exact = new Map<string, Candidate>();
  const prefixes = new Map<string, Candidate[]>();
  const generic: Candidate[] = [];
  const empty: Candidate[] = [];
  let firstDynamic = Infinity;

  for (const [order, route] of routes.entries()) {
    const segments = route.segments;
    if (segments.every((segment): segment is Extract<Segment, { kind: "static" }> =>
      segment.kind === "static" && !!segment.value && !segment.value.includes("/"))) {
      const key = "/" + segments.map((segment) => segment.value).join("/");
      if (!exact.has(key)) exact.set(key, { route, order });
      continue;
    }
    firstDynamic = Math.min(firstDynamic, order);
    const fixedLength = segments.some((segment) => segment.kind === "rest" || segment.kind === "optional")
      ? undefined : segments.length;
    const candidate = { route, order, fixedLength };
    const first = segments[0];
    if (first?.kind === "static") {
      const bucket = prefixes.get(first.value);
      if (bucket) bucket.push(candidate);
      else prefixes.set(first.value, [candidate]);
    } else {
      generic.push(candidate);
    }
  }

  return (pathname: string): { route: R; params: Params } | null => {
    const normalized = pathname === "/" || (pathname.startsWith("/") && !pathname.endsWith("/") && !pathname.includes("//"));
    let parts: readonly string[] | undefined;
    const key = normalized ? pathname : "/" + (parts = splitPath(pathname)).join("/");
    const hit = exact.get(key);
    if (hit && hit.order < firstDynamic) return { route: hit.route, params: {} };
    if (firstDynamic === Infinity) return null;

    const secondSlash = key.indexOf("/", 1);
    const prefix = parts?.[0] ?? key.slice(1, secondSlash === -1 ? undefined : secondSlash);
    const bucket = prefixes.get(prefix) ?? empty;
    const hitOrder = hit?.order ?? Infinity;
    let i = 0, j = 0;
    while (i < bucket.length || j < generic.length) {
      const local = bucket[i], other = generic[j];
      const candidate = !other || (local && local.order < other.order) ? bucket[i++] : generic[j++];
      if (candidate.order >= hitOrder) break;
      parts ??= splitPath(pathname);
      if (candidate.fixedLength !== undefined && candidate.fixedLength !== parts.length) continue;
      const params = matchParts(candidate.route.segments, parts);
      if (params) return { route: candidate.route, params };
    }
    return hit ? { route: hit.route, params: {} } : null;
  };
}
