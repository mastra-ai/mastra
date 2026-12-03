/**
 * Whether a pending promise may be handed to a caller other than the one that started it.
 *
 * Not on Cloudflare Workers: there a promise belongs to the request that created it, and once that request ends,
 * awaiting the promise from another request hangs or fails with "This promise was created by a request that has
 * since ended", depending on the workerd version. Settled promises can be shared. Workers are recognised by the
 * user agent Cloudflare documents for them; Node, Bun and Deno report their own. Workers without a global `navigator`
 * (the `no_global_navigator` flag, or compatibility dates before 2022-03-21) are recognised by `WebSocketPair`, a
 * global only workerd defines.
 */
export function canSharePendingPromises(): boolean {
  if (typeof navigator !== 'undefined') return navigator.userAgent !== 'Cloudflare-Workers';
  return !('WebSocketPair' in globalThis);
}

/**
 * Keeps a setup promise so later callers can reuse it. Where pending promises can be shared, `keep` receives `setup`
 * at once, so concurrent callers share one run. Elsewhere `keep` receives a settled promise once `setup` has
 * fulfilled, so each caller runs its own setup until one has finished: the setup must be safe to run concurrently.
 * Clearing the kept promise when setup rejects is left to the caller.
 */
export function keepSetupPromise<T>(setup: Promise<T>, keep: (promise: Promise<T>) => void): Promise<T> {
  if (canSharePendingPromises()) {
    keep(setup);
    return setup;
  }
  return setup.then(value => {
    keep(Promise.resolve(value));
    return value;
  });
}
