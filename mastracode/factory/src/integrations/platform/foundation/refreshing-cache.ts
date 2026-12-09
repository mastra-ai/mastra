/**
 * Three age limits, measured from when a value was read, as HTTP's `max-age`,
 * `stale-while-revalidate` and `stale-if-error`.
 */
export interface RefreshingCacheOptions {
  /** Younger than this, a value is served with no request. */
  freshUntilAgeMs: number;
  /** Younger than this, a value is served while one shared refresh runs in the background. */
  revalidateUntilAgeMs: number;
  /**
   * Older than `revalidateUntilAgeMs`, callers wait for the refresh. Only when it
   * fails is the old value served, while younger than this; past it the failure
   * reaches the caller as it does with no value.
   */
  staleIfErrorUntilAgeMs: number;
  maxEntries?: number;
}

/**
 * Cache for Platform answers that do not depend on the run, held by the
 * integration instance that owns the credential. Concurrent callers share one
 * load per key, and failures are never stored. With a healthy Platform no
 * caller gets a value older than `revalidateUntilAgeMs`.
 */
export class RefreshingCache<K, V> {
  readonly #freshUntilAgeMs: number;
  readonly #revalidateUntilAgeMs: number;
  readonly #staleIfErrorUntilAgeMs: number;
  readonly #maxEntries: number;
  readonly #values = new Map<K, { value: V; at: number }>();
  readonly #loads = new Map<K, Promise<V>>();
  #generation = 0;

  constructor(options: RefreshingCacheOptions) {
    this.#freshUntilAgeMs = options.freshUntilAgeMs;
    this.#revalidateUntilAgeMs = Math.max(options.revalidateUntilAgeMs, this.#freshUntilAgeMs);
    this.#staleIfErrorUntilAgeMs = Math.max(options.staleIfErrorUntilAgeMs, this.#revalidateUntilAgeMs);
    this.#maxEntries = options.maxEntries ?? 1000;
  }

  get(key: K, load: () => Promise<V>): Promise<V> {
    const cached = this.#values.get(key);
    if (!cached) return this.#load(key, load);
    const age = Date.now() - cached.at;
    if (age < this.#freshUntilAgeMs) return Promise.resolve(cached.value);
    const generation = this.#generation;
    const pending = this.#load(key, load);
    // A failed background refresh stores nothing, so the next call retries it.
    if (age < this.#revalidateUntilAgeMs) return Promise.resolve(cached.value);
    return pending.catch((error: unknown) => {
      // An invalidated value is never a fallback.
      if (this.#generation === generation && Date.now() - cached.at < this.#staleIfErrorUntilAgeMs) {
        return cached.value;
      }
      throw error;
    });
  }

  /** Drops every value; a load already running cannot store its answer. */
  invalidate(): void {
    this.#generation++;
    this.#values.clear();
    this.#loads.clear();
  }

  #load(key: K, load: () => Promise<V>): Promise<V> {
    const running = this.#loads.get(key);
    if (running) return running;
    const generation = this.#generation;
    const pending = (async () => load())().then(value => {
      if (this.#generation === generation) this.#store(key, value);
      return value;
    });
    this.#loads.set(key, pending);
    const settled = () => {
      if (this.#loads.get(key) === pending) this.#loads.delete(key);
    };
    pending.then(settled, settled);
    return pending;
  }

  /** Evicts the least recently stored key past `maxEntries`. */
  #store(key: K, value: V): void {
    this.#values.delete(key);
    this.#values.set(key, { value, at: Date.now() });
    if (this.#values.size > this.#maxEntries) {
      const oldest = this.#values.keys().next().value;
      if (oldest !== undefined) this.#values.delete(oldest);
    }
  }
}
