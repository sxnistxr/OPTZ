// Server-side rendering of one page into a complete HTML document (static pages, cached
// pages) or a stream (dynamic pages: the shell, layouts and _loading fallbacks go out first,
// async components and Suspense boundaries stream in as they finish), plus the data payload
// the browser fetches when it navigates to the same URL (SPA mode).
import type { ComponentType, ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import type { Segment } from "./match";
import { DEFAULT_OG_SIZE, type OgModule } from "./og-types";
import { ImageSizesContext } from "./image-component";
import { NotFound } from "./index";
import { StaticRouter, type LocaleInfo, type PageState } from "./runtime";
import type { ErrorModule, Head, LayoutModule, LoaderContext, PageModule, Params, RenderMode, ResolvedConfig } from "./types";

/** A parallel route slot, resolved for this URL. */
export interface SlotInput {
  page: PageModule;
  params: Params;
  data?: unknown;
}

export interface RenderInput {
  page: PageModule;
  layouts: LayoutModule[];
  error?: ErrorModule;
  loading?: { default: ComponentType<{ params: Params }> };
  /** Per layout index: slot name -> what it shows (null: nothing). */
  slots?: Array<Record<string, SlotInput | null> | undefined>;
  pattern: string;
  segments?: Segment[];
  render?: RenderMode;
  /** The public path, locale prefix included. */
  pathname: string;
  params: Params;
  /** Skip the loader (client-rendered shells). */
  skipLoader?: boolean;
  /** URL of this page's Open Graph image, if it has one. */
  og?: string;
  /** The registered image producer's size; omitted means DEFAULT_OG_SIZE. */
  ogSize?: OgModule["size"];
  /** URL base used by headTags when resolving relative metadata URLs. */
  metadataBase?: string;
  i18n?: LocaleInfo;
  ctx: Omit<LoaderContext, "params">;
}

export interface Assets {
  /** Script URL of the browser entry. */
  entry: string;
  /** Stylesheet URLs. */
  css: string[];
  /** Chunks to preload for this route (SPA: its module and layouts). */
  preload: string[];
  /** Islands mode: island id -> chunk URL, to preload the islands a page uses. */
  islands?: Record<string, string>;
  /** Font files to preload. */
  fonts?: string[];
  dev?: boolean;
  /** Dev: the build's id, so the browser can tell what changed after a rebuild. */
  build?: number;
}

export type Loaded =
  | { kind: "data"; payload: { data: unknown; head: Head } }
  | { kind: "redirect"; response: Response }
  | { kind: "notFound" };

export type Rendered =
  | { kind: "page"; html: string; payload: { data: unknown; head: Head }; status: number }
  | { kind: "stream"; stream: ReadableStream<Uint8Array>; nonce: string; status: number }
  | { kind: "redirect"; response: Response }
  | { kind: "notFound" };

const encoder = new TextEncoder();
const escapeHtml: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const esc = (s: string) => s.replace(/[&<>"]/g, (character) => escapeHtml[character]);

/** JSON that is safe inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/[<\u2028\u2029]/g, (character) => {
    if (character === "<") return "\\u003c";
    return character === "\u2028" ? "\\u2028" : "\\u2029";
  });
}

function attrs(values: Record<string, string | undefined>): string {
  let text = "";
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) text += ` ${name}="${esc(value)}"`;
  }
  return text;
}

const stripUndefined = <T extends object>(source: T): T =>
  Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined)) as T;

function absUrl(url: string, base: string | undefined): string {
  return base ? new URL(url, base).href : url;
}

interface PreparedAssets {
  fontAndCss: string;
  spaPreload: string;
  entryPreload: string;
  entryScript: string;
  streamEntry: string;
}

const preparedAssets = new WeakMap<Assets, PreparedAssets>();
function prepareAssets(assets: Assets): PreparedAssets {
  let p = preparedAssets.get(assets);
  if (p) return p;
  let fontLinks = "";
  if (assets.fonts && assets.fonts.length > 0) {
    for (let i = 0; i < assets.fonts.length; i++) {
      if (i > 0) fontLinks += "\n";
      fontLinks += `<link rel="preload" href="${assets.fonts[i]}" as="font" type="font/woff2" crossorigin>`;
    }
  }
  let cssLinks = "";
  if (assets.css.length > 0) {
    for (let i = 0; i < assets.css.length; i++) {
      if (i > 0) cssLinks += "\n";
      cssLinks += `<link rel="stylesheet" href="${assets.css[i]}">`;
    }
  }
  let spaPreload = "";
  if (assets.preload.length > 0) {
    for (let i = 0; i < assets.preload.length; i++) {
      if (i > 0) spaPreload += "\n";
      spaPreload += `<link rel="modulepreload" href="${assets.preload[i]}">`;
    }
  }
  p = {
    fontAndCss: fontLinks + cssLinks,
    spaPreload,
    entryPreload: `\n<link rel="modulepreload" href="${assets.entry}">`,
    entryScript: `<script type="module" src="${assets.entry}"></script>`,
    streamEntry: `\n<script type="module" src="${assets.entry}"></script>`,
  };
  preparedAssets.set(assets, p);
  return p;
}

/**
 * Resolve layout metadata in nesting order, then apply the page's metadata.
 * Open Graph and Twitter fields inherit individually; explicit image arrays replace
 * inherited arrays. A generated PNG supplies image metadata only when images are absent.
 */
export function mergeHead(input: RenderInput, data: unknown): Head {
  const locale = input.ctx.locale;
  const metaBase = input.metadataBase;
  /** Resolve the selected Twitter image, including Open Graph and generated fallbacks. */
  const selectedImage = (head: Head): string | undefined => {
    const og = head.openGraph?.images?.[0];
    const url = head.twitter?.images?.[0] ?? (typeof og === "string" ? og : og?.url)
      ?? (head.openGraph?.images === undefined ? input.og : undefined);
    return url ? absUrl(url, metaBase) : undefined;
  };
  /** Inherit social fields, retaining alt text only while its selected image is unchanged. */
  const merge = (parent: Head, child: Head): Head => {
    const merged: Head = { ...parent, ...stripUndefined(child) };
    if (parent.openGraph || child.openGraph) merged.openGraph = { ...parent.openGraph, ...stripUndefined(child.openGraph ?? {}) };
    if (parent.twitter || child.twitter) merged.twitter = { ...parent.twitter, ...stripUndefined(child.twitter ?? {}) };
    if (merged.twitter && parent.twitter?.imageAlt !== undefined && child.twitter?.imageAlt === undefined && selectedImage(parent) !== selectedImage(merged)) {
      delete merged.twitter.imageAlt;
    }
    return merged;
  };
  let out: Head = { meta: [], links: [] };
  for (const layout of input.layouts) {
    const head = layout.head?.({ params: input.params, locale });
    if (head) out = merge(out, head);
  }
  const pageHead = input.page.head?.(data as never, { params: input.params, locale });
  if (pageHead) out = merge(out, pageHead);
  if (input.og) {
    out.openGraph = { ...out.openGraph, images: out.openGraph?.images ?? [{ url: input.og, ...(input.ogSize ?? DEFAULT_OG_SIZE), type: "image/png", alt: out.title }] };
    out.twitter = { card: "summary_large_image", ...out.twitter };
  }
  return out;
}

/** The <head> tags for a page's merged head. Relative URLs become absolute with site.url. */
export function headTags(head: Head, config: ResolvedConfig, pathname: string, i18n?: LocaleInfo): string {
  const base = config.site?.url;
  const tags: string[] = [`<title>${esc(head.title ?? "")}</title>`];
  const meta = (values: Record<string, string | undefined>) => tags.push(`<meta${attrs(values)}>`);
  const link = (values: Record<string, string | undefined>) => tags.push(`<link${attrs(values)}>`);
  if (head.description) meta({ name: "description", content: head.description });
  if (head.keywords?.length) meta({ name: "keywords", content: head.keywords.join(", ") });
  if (head.robots) {
    const r = head.robots;
    meta({ name: "robots", content: typeof r === "string" ? r : `${r.index === false ? "noindex" : "index"}, ${r.follow === false ? "nofollow" : "follow"}` });
  }
  if (head.themeColor) meta({ name: "theme-color", content: head.themeColor });
  if (head.canonical) link({ rel: "canonical", href: absUrl(head.canonical, base) });

  const og = head.openGraph;
  let firstOg: { raw: string; resolved: string; alt?: string } | undefined;
  if (og) {
    const property = (name: string, value?: string) => value !== undefined && meta({ property: `og:${name}`, content: value });
    property("title", og.title ?? head.title);
    property("description", og.description ?? head.description);
    property("type", og.type ?? "website");
    property("url", absUrl(og.url ?? head.canonical ?? pathname, base));
    property("site_name", og.siteName);
    property("locale", og.locale ?? i18n?.locale);
    for (const image of og.images ?? []) {
      const img = typeof image === "string" ? { url: image } : image;
      const resolved = absUrl(img.url, base);
      firstOg ??= { raw: img.url, resolved, alt: img.alt };
      property("image", resolved);
      if (resolved.startsWith("https://")) property("image:secure_url", resolved);
      property("image:type", img.type);
      if (img.width) property("image:width", String(img.width));
      if (img.height) property("image:height", String(img.height));
      if (img.alt) property("image:alt", img.alt);
    }
    if (og.publishedTime) meta({ property: "article:published_time", content: og.publishedTime });
    for (const author of og.authors ?? []) meta({ property: "article:author", content: author });
  }
  const twitter = head.twitter;
  if (twitter || og) {
    const name = (key: string, value?: string) => value !== undefined && meta({ name: `twitter:${key}`, content: value });
    name("card", twitter?.card ?? "summary");
    name("site", twitter?.site);
    name("creator", twitter?.creator);
    name("title", twitter?.title ?? og?.title ?? head.title);
    name("description", twitter?.description ?? og?.description ?? head.description);
    const image = twitter?.images?.[0] ?? firstOg?.raw;
    if (image) {
      const resolved = firstOg?.raw === image ? firstOg.resolved : absUrl(image, base);
      name("image", resolved);
      name("image:alt", twitter?.imageAlt ?? (resolved === firstOg?.resolved ? firstOg.alt : undefined));
    }
  }
  for (const [lang, href] of Object.entries(head.alternates?.languages ?? {})) link({ rel: "alternate", hreflang: lang, href: absUrl(href, base) });
  for (const [type, href] of Object.entries(head.alternates?.types ?? {})) link({ rel: "alternate", type, href: absUrl(href, base) });
  for (const values of config.head?.meta ?? []) meta(values);
  for (const values of head.meta ?? []) meta(values);
  for (const values of config.head?.links ?? []) link(values);
  for (const values of head.links ?? []) link(values);
  return tags.join("\n");
}

/** Runs the page's loader (thrown Responses become redirects, NotFound becomes a 404) and
 *  computes the merged head. This is what `/_optz/data/...` serves. */
export async function loadData(input: RenderInput): Promise<Loaded> {
  let data: unknown = null;
  if (input.page.loader && !input.skipLoader) {
    try {
      data = await input.page.loader({ ...input.ctx, params: input.params });
    } catch (e) {
      if (e instanceof Response) return { kind: "redirect", response: e };
      if (e instanceof NotFound) return { kind: "notFound" };
      throw e;
    }
  }
  return { kind: "data", payload: { data: data ?? null, head: mergeHead(input, data) } };
}

async function slotNodes(input: RenderInput): Promise<PageState["slots"]> {
  if (!input.slots) return undefined;
  return Promise.all(
    input.slots.map(async (s) => {
      if (!s) return undefined;
      const out: Record<string, ReactNode> = {};
      for (const [name, v] of Object.entries(s)) {
        if (!v) {
          out[name] = null;
          continue;
        }
        const data = v.page.loader ? await v.page.loader({ ...input.ctx, params: v.params }) : null;
        const C = v.page.default as ComponentType<{ data: unknown; params: Params; locale?: string }>;
        out[name] = <C data={data} params={v.params} locale={input.ctx.locale} />;
      }
      return out;
    }),
  );
}

/** A thrown redirect() or notFound() during rendering, wherever it happened. */
function control(e: unknown): Extract<Loaded, { kind: "redirect" | "notFound" }> | null {
  if (e instanceof Response) return { kind: "redirect", response: e };
  if (e instanceof NotFound) return { kind: "notFound" };
  return null;
}

export interface RenderOptions {
  /** Stream the response (dynamic pages). Default: render it whole. */
  stream?: boolean;
}

export async function renderPage(input: RenderInput, assets: Assets, config: ResolvedConfig, opts: RenderOptions = {}): Promise<Rendered> {
  // A loader that throws is a page error like a render error: _error.tsx shows it (status 500).
  let loaded: Loaded;
  let loaderError: unknown;
  try {
    loaded = await loadData(input);
  } catch (e) {
    if (!input.error) throw e;
    console.error("optz: loader error:", e);
    loaderError = e;
    let head: Head = {};
    try {
      head = mergeHead(input, null);
    } catch {}
    loaded = { kind: "data", payload: { data: null, head } };
  }
  if (loaded.kind !== "data") return loaded;
  const { data, head } = loaded.payload;
  const state: PageState = {
    pathname: input.pathname,
    params: input.params,
    data,
    Page: input.page.default as PageState["Page"],
    layouts: input.layouts.map((layout) => layout.default),
    ErrorView: input.error?.default,
    Loading: input.loading?.default,
    slots: input.slots ? await slotNodes(input) : undefined,
    i18n: input.i18n,
  };
  const islandsMode = config.client.mode === "islands";
  const lang = input.ctx.locale ?? config.lang ?? "en";

  const boot: Record<string, unknown> = islandsMode ? { pattern: input.pattern, params: input.params } : { pattern: input.pattern, params: input.params, data };
  if (islandsMode && input.render === "client" && input.segments) boot.segments = input.segments;
  if (input.i18n) boot.i18n = input.i18n;
  if (assets.dev) boot.dev = assets.build ?? true;

  const prep = prepareAssets(assets);
  const docHead = (scriptsInHead: string, preloadStr: string) => `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headTags(head, config, input.pathname, input.i18n)}
${prep.fontAndCss}
${preloadStr}${scriptsInHead}
</head>
<body>
<div id="__optz">`;

  if (loaderError !== undefined) return renderError(input, state, loaderError, docHead, boot, assets, prep, islandsMode, config);

  const tree = <ImageSizesContext.Provider value={config.images.sizes}><StaticRouter state={state} /></ImageSizesContext.Provider>;

  // ---- streamed: the document head goes out at once, React's output follows ----------------
  if (opts.stream) {
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    let late: Extract<Loaded, { kind: "redirect" | "notFound" }> | null = null;
    let reactStream: ReadableStream<Uint8Array>;
    try {
      reactStream = await renderToReadableStream(tree, {
        nonce,
        signal: input.ctx.request?.signal,
        onError(e) {
          const c = control(e);
          if (c) late ??= c;
          else console.error("optz: render error:", e);
        },
      });
    } catch (e) {
      const c = control(e);
      if (c) return c;
      if (!input.error) throw e;
      return renderError(input, state, e, docHead, boot, assets, prep, islandsMode, config);
    }
    // The browser entry is a deferred module script, so it runs after the whole stream is in.
    const start = encoder.encode(docHead(prep.streamEntry, islandsMode ? "" : prep.spaPreload));
    const reader = reactStream.getReader();
    let sentHead = false;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sentHead) {
          sentHead = true;
          controller.enqueue(start);
          return;
        }
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (canceled) return;
          reader.releaseLock();
          throw error;
        }
        if (canceled) return;
        if (!chunk.done) {
          controller.enqueue(chunk.value);
          return;
        }
        reader.releaseLock();
        const tail = late?.kind === "redirect" ? `<meta http-equiv="refresh" content="0;url=${esc(late.response.headers.get("Location") ?? "/")}">` : "";
        controller.enqueue(encoder.encode(`</div>${tail}\n<script type="application/json" id="__optz_boot">${scriptJson(boot)}</script>\n</body>\n</html>\n`));
        controller.close();
      },
      async cancel(reason) {
        canceled = true;
        try { await reader.cancel(reason); }
        finally { reader.releaseLock(); }
      },
    });
    return { kind: "stream", stream, nonce, status: 200 };
  }

  // Wait for async components and Suspense before publishing a complete document.
  let body: string;
  let thrown: Extract<Loaded, { kind: "redirect" | "notFound" }> | null = null;
  try {
    // No client abort signal here: this document can be stored in the response cache and shared
    // with other visitors (and with SWR refreshes), so one visitor leaving must not publish a page
    // whose pending Suspense boundaries were aborted into fallbacks.
    const stream = await renderToReadableStream(tree, {
      onError(e) {
        const c = control(e);
        if (c) thrown ??= c;
        else console.error("optz: render error:", e);
      },
    });
    await stream.allReady;
    body = await new Response(stream).text();
  } catch (e) {
    const c = control(e);
    if (c) return c;
    if (!input.error) throw e;
    return renderError(input, state, e, docHead, boot, assets, prep, islandsMode, config);
  }
  if (thrown) return thrown;
  return { kind: "page", ...assemble(body, docHead, boot, assets, prep, islandsMode, config), payload: { data, head }, status: 200 };
}

const ISLAND_ID_RE = /<optz-island data-id="([^"]+)"/g;

function assemble(
  body: string,
  docHead: (s: string, p: string) => string,
  boot: Record<string, unknown>,
  assets: Assets,
  prep: PreparedAssets,
  islandsMode: boolean,
  config: ResolvedConfig,
) {
  let scripts = "";
  let preloadStr = "";
  if (islandsMode) {
    const hasIsland = body.indexOf("<optz-island") !== -1;
    if (hasIsland && assets.islands) {
      let seen: Set<string> | undefined;
      ISLAND_ID_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ISLAND_ID_RE.exec(body)) !== null) {
        const id = match[1];
        const url = assets.islands[id];
        if (!url) continue;
        if (!seen) seen = new Set();
        else if (seen.has(id)) continue;
        seen.add(id);
        preloadStr += (preloadStr ? "\n" : "") + `<link rel="modulepreload" href="${url}">`;
      }
    }
    // A page with no islands or scripts needs no JS, unless HTML-swap navigation is on.
    if (hasIsland || body.indexOf("<optz-script") !== -1 || config.client.navigation || assets.dev) {
      scripts = prep.entryScript;
    }
  } else {
    preloadStr = prep.spaPreload;
    scripts = prep.entryScript;
  }
  const html = `${docHead(scripts ? prep.entryPreload : "", preloadStr)}${body}</div>
<script type="application/json" id="__optz_boot">${scriptJson(boot)}</script>
${scripts}
</body>
</html>
`;
  return { html };
}

/** The page threw while rendering: render the nearest _error.tsx in its place (status 500). */
async function renderError(
  input: RenderInput,
  state: PageState,
  error: unknown,
  docHead: (s: string, p: string) => string,
  boot: Record<string, unknown>,
  assets: Assets,
  prep: PreparedAssets,
  islandsMode: boolean,
  config: ResolvedConfig,
): Promise<Rendered> {
  // React's onError has already logged it. In production the page gets a generic error with a
  // digest (logged next to the real one) instead of a message that could leak internals.
  const View = input.error!.default;
  const real = error instanceof Error ? error : new Error(String(error));
  let err = real;
  if (!assets.dev) {
    const digest = (crypto.randomUUID?.() ?? String(Date.now())).slice(0, 8);
    console.error(`optz: page error ${digest}: ${real.message}`);
    err = Object.assign(new Error("Something went wrong."), { digest });
  }
  const failed: PageState = { ...state, Loading: undefined, Page: () => <View error={err} params={input.params} /> };
  const stream = await renderToReadableStream(<ImageSizesContext.Provider value={config.images.sizes}><StaticRouter state={failed} /></ImageSizesContext.Provider>);
  await stream.allReady;
  const body = await new Response(stream).text();
  return { kind: "page", ...assemble(body, docHead, boot, assets, prep, islandsMode, config), payload: { data: null, head: {} }, status: 500 };
}
