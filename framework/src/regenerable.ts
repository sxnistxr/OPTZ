// Which built files can change after the build: pages with `revalidate` or `tags` (ISR, and the
// pages revalidateTag() rebuilds), their navigation data, and prerendered API responses with
// either. A deployment adapter leaves these to the function, whose ISR keeps them fresh; a CDN
// copy would serve the build's version forever.
import type { Manifest, ManifestRoute } from "./manifest";
import { matchRoute } from "./match";
import type { ResolvedConfig } from "./types";

const changes = (r: ManifestRoute) => r.revalidate !== undefined || !!r.tags?.length;

/** A test for URL paths of built files (`/docs`, `/_optz/data/docs.json`, `/api/feed`). */
export function regenerable(manifest: Manifest, config: ResolvedConfig): (path: string) => boolean {
  const routes = manifest.routes.filter(changes);
  if (!routes.length) return () => false;
  const locales = config.i18n?.locales ?? [];
  const inner = (path: string) => {
    const first = path.split("/")[1];
    return first && locales.includes(first) ? path.slice(first.length + 1) || "/" : path;
  };
  return (path) => {
    let p = path;
    if (p.startsWith("/_optz/data/") && p.endsWith(".json")) {
      p = p.slice("/_optz/data".length, -".json".length);
      if (p === "/index") p = "/";
    } else if (p.startsWith("/_optz/")) return false;
    return !!matchRoute(routes, inner(p));
  };
}
