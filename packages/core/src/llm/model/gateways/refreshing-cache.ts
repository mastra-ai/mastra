/** How long a downloaded model catalog is served before a call refreshes it in the background. */
export const CATALOG_REFRESH_MS = 5 * 60_000;

/** After a catalog download fails, how long the last good catalog is served before the next try. */
export const CATALOG_RETRY_MS = 60_000;

interface Entry<V> {
  value: V | undefined;
  hasValue: boolean;
  nextFetchAt: number;
  inflight: Promise<void> | undefined;
  error: unknown;
  /** {@link RefreshingCache.version} when this key's value last changed; 0 before that. */
  version: number;
  /** Bumped by {@link RefreshingCache.invalidate}, so a download running across it does not count as fresh. */
  invalidations: number;
}

export interface RefreshingCacheOptions {
  /** How long a value is served before the next call downloads it again in the background. */
  refreshAfterMs: number;
  /** After a failed download, how long the last good value is served before the next try. */
  retryAfterMs: number;
  /** After a failed download with nothing to serve, how long before the next try. Defaults to 0: the next call retries. */
  retryEmptyAfterMs?: number;
  /** Least recently used keys are dropped past this many. */
  maxEntries?: number;
  /** A failure that makes the last good value wrong to serve, such as a revoked credential. Drops the value, so the next call waits for a download. */
  discardsValue?: (error: unknown) => boolean;
}

/**
 * Keyed stale-while-revalidate cache for catalogs downloaded over the network.
 *
 * Once a value is older than `refreshAfterMs`, the next call downloads it
 * again in the background and keeps serving the last good value, including
 * when the download fails, unless `discardsValue` says the failure voids it.
 * A call waits only while its key has nothing to serve: before its first
 * successful download. Concurrent calls for one key share one download.
 */
export class RefreshingCache<K, V> {
  readonly #options: RefreshingCacheOptions;
  readonly #entries = new Map<K, Entry<V>>();
  #version = 0;

  constructor(options: RefreshingCacheOptions) {
    this.#options = options;
  }

  /** Bumped each time a download stores or drops a value, so callers can tell when to rebuild what they derive from the values. */
  get version(): number {
    return this.#version;
  }

  /**
   * The {@link version} at which `key`'s value last changed, or 0 when it never had one. Changes only for
   * that key, so callers that read a few keys can skip rebuilds caused by others.
   */
  versionOf(key: K): number {
    return this.#entries.get(key)?.version ?? 0;
  }

  /** The last good value, without downloading. */
  peek(key: K): V | undefined {
    return this.#entries.get(key)?.value;
  }

  /** Whether the next {@link refresh} for `key` starts a download. */
  isDue(key: K): boolean {
    return (this.#entries.get(key)?.nextFetchAt ?? 0) <= Date.now();
  }

  /**
   * Starts a download for `key` when it is due and none is running. Resolves
   * once the running download settles; rejects only when it failed with
   * nothing cached to fall back on.
   */
  refresh(key: K, load: () => Promise<V>): Promise<void> {
    const entry = this.#entry(key);
    if (entry.inflight) return entry.inflight;
    if (!this.isDue(key)) return Promise.resolve();

    const invalidations = entry.invalidations;
    // Invalidated while downloading: the result may predate the change, so the next call downloads again.
    const due = (delayMs: number) => (entry.invalidations === invalidations ? Date.now() + delayMs : 0);
    const inflight = (async () => {
      try {
        entry.value = await load();
        entry.hasValue = true;
        entry.error = undefined;
        entry.nextFetchAt = due(this.#options.refreshAfterMs);
        this.#version += 1;
        entry.version = this.#version;
      } catch (error) {
        entry.error = error;
        if (entry.hasValue && this.#options.discardsValue?.(error)) {
          entry.value = undefined;
          entry.hasValue = false;
          this.#version += 1;
          entry.version = this.#version;
        }
        entry.nextFetchAt = due(entry.hasValue ? this.#options.retryAfterMs : (this.#options.retryEmptyAfterMs ?? 0));
        if (!entry.hasValue) throw error;
      } finally {
        entry.inflight = undefined;
        // Keep the most recently used key, not the one that just settled. Pending get() calls hold their
        // entry, so dropping it here loses nothing.
        this.#trim([...this.#entries.keys()].at(-1));
      }
    })();
    entry.inflight = inflight;
    // Callers serving a cached value do not wait on the download.
    inflight.catch(() => {});
    return inflight;
  }

  /** The cached value, refreshed in the background when due; waits for the download only while there is none. */
  async get(key: K, load: () => Promise<V>): Promise<V> {
    const refresh = this.refresh(key, load);
    const entry = this.#entry(key);
    if (!entry.hasValue) await refresh;
    if (!entry.hasValue) throw entry.error;
    return entry.value as V;
  }

  /** Download `key` (or every key) again on its next call, serving the current values meanwhile. */
  invalidate(key?: K): void {
    const entries = key === undefined ? [...this.#entries.values()] : [this.#entries.get(key)];
    for (const entry of entries) {
      if (!entry) continue;
      entry.nextFetchAt = 0;
      entry.invalidations += 1;
    }
  }

  clear(): void {
    this.#entries.clear();
  }

  #entry(key: K): Entry<V> {
    let entry = this.#entries.get(key);
    if (entry) {
      // Re-insert so the map stays ordered from least to most recently used.
      this.#entries.delete(key);
    } else {
      entry = {
        value: undefined,
        hasValue: false,
        nextFetchAt: 0,
        inflight: undefined,
        error: undefined,
        version: 0,
        invalidations: 0,
      };
    }
    this.#entries.set(key, entry);
    this.#trim(key);
    return entry;
  }

  /**
   * Drops least recently used keys past `maxEntries`. Skips `keep` (the key being requested) and keys
   * still downloading, so later calls for them keep sharing that download; those are trimmed once it settles.
   */
  #trim(keep?: K): void {
    const max = this.#options.maxEntries;
    if (max === undefined) return;
    for (const [candidate, { inflight }] of this.#entries) {
      if (this.#entries.size <= max) return;
      if (candidate === keep || inflight) continue;
      this.#entries.delete(candidate);
    }
  }
}
