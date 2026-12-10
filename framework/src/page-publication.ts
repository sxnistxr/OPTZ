import { privateResponse } from "./cache";
import { ogPath } from "./manifest";
import type { OgModule } from "./og-types";

/** A page may render temporary metadata without making that result shared or durable. */
export class PagePublication {
  constructor(readonly og: string | undefined, readonly ogSize: OgModule["size"], private readonly complete: boolean) {}

  /** Temporary metadata is always rendered privately, bypassing the caller's shared cache. */
  respond(produce: () => Promise<Response>, share = produce): Promise<Response> {
    return this.complete ? share() : produce().then(privateResponse);
  }

  /** Preserve the previous durable snapshot until producer metadata is complete. */
  async publish(update: () => Promise<void>): Promise<void> {
    if (this.complete) await update();
  }
}

const COMPLETE_PUBLICATION = new PagePublication(undefined, undefined, true);

/** Shares project imports and owns optional producer readiness for each page publication. */
export class PageModules {
  private readonly modules = new Map<string, Promise<unknown>>();
  private readonly resolved = new Map<string, unknown>();

  constructor(private readonly importModule: (file: string) => Promise<unknown>, private readonly prerender = false) {}

  /** Synchronous read for already-loaded modules (avoids async microtask overhead on hot paths). */
  getSync<T>(file: string): T | undefined {
    return this.resolved.get(file) as T | undefined;
  }

  /** Reuse one import promise per project file across page and image requests. */
  load<T>(file: string): Promise<T> {
    let pending = this.modules.get(file);
    if (!pending) {
      pending = this.importModule(file).then((mod) => {
        if (this.modules.get(file) === pending) this.resolved.set(file, mod);
        return mod;
      });
      this.modules.set(file, pending);
    }
    return pending as Promise<T>;
  }

  /** True if the page has no OG producer or its producer is already resolved. */
  isProducerReady(file: string | undefined): boolean {
    return !file || this.resolved.has(file);
  }

  /** Resolve image metadata and publication eligibility from the same producer readiness. */
  publication(file: string | undefined, pathname: string): PagePublication | Promise<PagePublication> {
    if (!file) return COMPLETE_PUBLICATION;
    const ready = this.resolved.get(file) as OgModule | undefined;
    if (ready !== undefined) return new PagePublication(ogPath(pathname), ready.size, true);
    return this.optionalProducer(file).then((producer) => new PagePublication(ogPath(pathname), producer?.size, producer !== undefined));
  }

  /** Wait at most 100 ms live, await prerenders fully, and evict rejected imports for retry. */
  private async optionalProducer(file: string): Promise<OgModule | undefined> {
    let timer: number | ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = this.load<OgModule>(file);
      const optional = pending.catch(() => {
        // Evict only this rejection; a timed-out pending import stays shared.
        if (this.modules.get(file) === pending) {
          this.modules.delete(file);
          this.resolved.delete(file);
        }
        return undefined;
      });
      // Built metadata must match the generated image, regardless of import duration.
      if (this.prerender) return await optional;
      return await Promise.race([
        optional,
        new Promise<undefined>((resolve) => { timer = setTimeout(resolve, 100); }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
