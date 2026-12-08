import type { WebsiteMap } from "./reconnaissance-types.js";

export interface CachedWebsiteMap {
  readonly map: WebsiteMap;
  readonly cachedAt: string;
  readonly lastInspectedAt: string;
  readonly isPartial: boolean;
  readonly websiteId: string;
  /** Connection that produced this map, when known. */
  readonly connectionId?: string;
}

/**
 * Website maps are cached per connection scope: identical website IDs
 * from different connections/accounts must never collide. Callers that
 * know their connection pass it as `scope`; the unscoped form remains
 * only for legacy/local use.
 */
export class WebsiteMapCache {
  private readonly cache = new Map<string, CachedWebsiteMap>();

  private key(websiteId: string, scope?: string): string {
    return scope ? `${scope}\u0000${websiteId}` : websiteId;
  }

  get(websiteId: string, scope?: string): CachedWebsiteMap | undefined {
    return this.cache.get(this.key(websiteId, scope));
  }

  set(websiteId: string, map: WebsiteMap, scope?: string): CachedWebsiteMap {
    const now = new Date().toISOString();
    const cached: CachedWebsiteMap = {
      map,
      cachedAt: now,
      lastInspectedAt: map.website.inspectedAt,
      isPartial: map.completeness !== "complete",
      websiteId,
      ...(scope ? { connectionId: scope } : {}),
    };
    this.cache.set(this.key(websiteId, scope), cached);
    return cached;
  }

  invalidate(websiteId: string, scope?: string): void {
    this.cache.delete(this.key(websiteId, scope));
  }

  clear(): void {
    this.cache.clear();
  }

  has(websiteId: string, scope?: string): boolean {
    return this.cache.has(this.key(websiteId, scope));
  }
}
