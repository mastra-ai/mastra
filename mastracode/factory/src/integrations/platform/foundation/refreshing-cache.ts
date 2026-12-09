export interface RefreshingCacheOptions {
  /** How long a value is served without asking again. */
  freshMs: number;
  /**
   * How old a value may get and still be served while a refresh runs. Past it
   * the caller waits for the load again, so while the Platform keeps failing a
   * value is served for at most this long after it was read.
   */
  maxAgeMs: number;
  maxEntries?: number;
}

/**
 * Per-process cache for Platform answers that do not depend on the run.
 * Concurrent callers share one load, a value older than `freshMs` is served
 * while one refresh runs, and failures are never stored.
 */
export class RefreshingCache<K, V> {
  readonly #freshMs: number;
  readonly #maxAgeMs: number;
  readonly #maxEntries: number;
  readonly #values = new Map<K, { value: V; at: number }>();
  readonly #loads = new Map<K, Promise<V>>();
  #generation = 0;

  constructor(options: RefreshingCacheOptions) {
    this.#freshMs = options.freshMs;
    this.#maxAgeMs = Math.max(options.maxAgeMs, options.freshMs);
    this.#maxEntries = options.maxEntries ?? 1000;
  }

  get(key: K, load: () => Promise<V>): Promise<V> {
    const cached = this.#values.get(key);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < this.#freshMs) return Promise.resolve(cached.value);
    const pending = this.#load(key, load);
    // A failed background refresh stores nothing, so the next call retries it.
    if (cached && age < this.#maxAgeMs) return Promise.resolve(cached.value);
    return pending;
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

  #store(key: K, value: V): void {
    this.#values.delete(key);
    this.#values.set(key, { value, at: Date.now() });
    if (this.#values.size > this.#maxEntries) {
      const oldest = this.#values.keys().next().value;
      if (oldest !== undefined) this.#values.delete(oldest);
    }
  }
}
