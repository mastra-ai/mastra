const MAX_ENTRIES = 200;

interface InFlight<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

/**
 * Remembers suggestions by thread and latest reply, so every open tab or client of a thread shares
 * one model call. Concurrent callers join the call in flight, and it is aborted only once every one
 * of them has stopped waiting. Failed calls are not remembered.
 */
export class PromptSuggestionCache<T> {
  #results = new Map<string, T>();
  #inFlight = new Map<string, InFlight<T>>();

  async get(key: string, run: (signal: AbortSignal) => Promise<T>, abortSignal?: AbortSignal): Promise<T | null> {
    if (abortSignal?.aborted) return null;
    if (this.#results.has(key)) {
      const value = this.#results.get(key) as T;
      // Refresh recency.
      this.#results.delete(key);
      this.#results.set(key, value);
      return value;
    }

    let entry = this.#inFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created = { controller, waiters: 0 } as InFlight<T>;
      const forget = () => {
        if (this.#inFlight.get(key) === created) this.#inFlight.delete(key);
      };
      created.promise = run(controller.signal).then(
        value => {
          forget();
          if (!controller.signal.aborted) this.#remember(key, value);
          return value;
        },
        error => {
          forget();
          throw error;
        },
      );
      entry = created;
      this.#inFlight.set(key, entry);
    }
    return this.#wait(key, entry, abortSignal);
  }

  #wait(key: string, entry: InFlight<T>, abortSignal?: AbortSignal): Promise<T | null> {
    entry.waiters += 1;
    if (!abortSignal) return entry.promise.finally(() => (entry.waiters -= 1));

    return new Promise<T | null>((resolve, reject) => {
      let settled = false;
      const leave = () => {
        abortSignal.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        leave();
        if (entry.waiters === 0) {
          entry.controller.abort();
          if (this.#inFlight.get(key) === entry) this.#inFlight.delete(key);
        }
        resolve(null);
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        value => {
          if (settled) return;
          settled = true;
          leave();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          leave();
          reject(error);
        },
      );
    });
  }

  #remember(key: string, value: T) {
    this.#results.set(key, value);
    while (this.#results.size > MAX_ENTRIES) {
      const oldest = this.#results.keys().next().value;
      if (oldest === undefined) break;
      this.#results.delete(oldest);
    }
  }
}
