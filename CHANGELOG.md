# Changelog

Notable changes to the packages published from this repository. Versions follow
[semver](https://semver.org/). The framework is `@sxnistxr/optz`; the optional modules are
listed under their own names.

## @sxnistxr/optz 0.5.0

On `main` since December 11, 2026 (release PR #19, fixes #18 and #20).

### Added

- `server.workers` (`number | "auto"`, default `1`) runs several worker processes for
  `optz start`. It can be overridden with `--workers N|auto` or `OPTZ_WORKERS`. On Linux the
  workers share one port through `SO_REUSEPORT`. The CLI and the standalone server share the
  same worker supervision.
- `server.nativeStatic` (`"auto" | "all" | false`, default `"auto"`) uses Bun's router for
  eligible static assets, pages and prerendered APIs. `"auto"` covers uncompressed assets and
  simple static routes, `"all"` also covers compressed and regenerating routes, and `false`
  keeps OPTZ dispatch. Also available as `--native-static` and `OPTZ_NATIVE_STATIC`.
- `optz nginx --workers N` and `--platform linux|darwin|win32`. The config is generated for the
  platform the server runs on (default `linux`, one shared upstream) instead of the machine
  running the command. `--workers auto` and `server.workers: "auto"` resolve to the core count,
  and throw for a different platform because the server's core count isn't known.
- Signed peer revalidations are relayed to sibling workers.

### Changed

- Faster static dispatch and warm cache hits, with origin and `Vary` isolation, credential
  cache rules, content negotiation, middleware and static regeneration unchanged. Median
  dispatch on Windows with Bun 1.4.5: static HTML 2.33 µs to 0.80 µs, static HTML with
  middleware 3.62 µs to 1.92 µs, warm cached API 7.28 µs to 1.51 µs.
- Parallel build work is bounded, and React responses stream with backpressure.
- `optz build`, `export` and `start` re-run themselves with `NODE_ENV=production` when
  `NODE_ENV` is unset, so React and Bun's JSX transform agree on the mode.
- Page publication and navigation transactions live in `page-publication.ts` and
  `navigation.ts`. Failed view transition commits recover through document navigation, and
  failed commits at fragment targets reload.
- Social previews honor each OG producer's dimensions and the selected image's alt text across
  layout and page overrides. Optional OG imports are bounded, and page rendering no longer waits
  on them.

### Fixed

- A visitor who disconnects can no longer cause a half-rendered page to be cached and served to
  the next visitor (non-streamed, cacheable renders ignore the client's abort signal).
- API `GET` and `HEAD` answers always go through the response cache rules, so answers built from
  middleware locals stay private even with the response cache off.
- Trailing-slash redirects collapse leading slashes, so `//evil.com/` can't redirect off-site.
- Stale-while-revalidate starts one refresh per stored entry.
- A failed satori or resvg import is retried instead of the failure being cached. Temporary OG
  metadata fallbacks are not cached.
- Windows builds emit valid `/assets/` URLs, and dev Fast Refresh works for
  `export default function` islands that use hooks (#18).
- `hydrate="visible"` islands whose server output is empty or text only now hydrate, by
  observing the parent element instead of the `display: contents` wrapper (#18).
- Retained islands keep input focus on refresh.

## @sxnistxr/optz-auth 0.1.1

- `better-auth` and `@better-auth/passkey` 1.7.14 to 1.7.16, which fixes phone numbers that
  could be claimed before they were verified
  ([GHSA-q747-mqgr-4gh7](https://github.com/advisories/GHSA-q747-mqgr-4gh7)).

## @sxnistxr/optz 0.4.1

Published October 31, 2026.

### Fixed

- npm consumers no longer receive Satori's pinned `fflate` 0.7.3 (CVE-2026-45820). The package
  bundles Satori's dependency tree with patched `fflate` 0.7.5 and refuses to pack an unpatched
  tree (#14).
- The published package includes the MIT license and third-party notices (#14).
