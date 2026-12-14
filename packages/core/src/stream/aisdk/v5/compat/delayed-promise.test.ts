import { describe, expect, it } from 'vitest';
import { DelayedPromise } from './delayed-promise';

describe('DelayedPromise', () => {
  it('replaces a settled value for a caller that already awaited the provisional one', async () => {
    const delayed = new DelayedPromise<number>();
    const first = delayed.promise;

    delayed.resolve(100);
    expect(await first).toBe(100);

    delayed.resolve(150);
    expect(await delayed.promise).toBe(150);
    expect(await first).toBe(100);
  });

  it('does not keep a resolver for a promise created after it already settled', async () => {
    const delayed = new DelayedPromise<number>();
    delayed.resolve(100);

    const settled = delayed.promise;
    expect(await settled).toBe(100);

    delayed.resolve(150);
    expect(await delayed.promise).toBe(150);
  });

  it('keeps each resumed value for callers holding successive usage promises', async () => {
    const delayed = new DelayedPromise<number>();
    delayed.resolve(100);

    const suspended = delayed.promise;
    delayed.resolve(150);
    const firstResume = delayed.promise;
    delayed.resolve(200);

    expect(await suspended).toBe(100);
    expect(await firstResume).toBe(150);
    expect(await delayed.promise).toBe(200);
  });

  it('does not create an unhandled rejection when resolve follows a handled rejection (#30604)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const delayed = new DelayedPromise<unknown[]>();
      const providerError = new Error('provider failed');
      // The model error rejects the promise before abort reads it. Abort then
      // attaches a handler (`output.steps.catch`), and the terminal finish
      // resolves the same key.
      delayed.reject(providerError);
      const handled = delayed.promise.catch(error => error);
      delayed.resolve([]);

      await expect(handled).resolves.toBe(providerError);
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await expect(delayed.promise).rejects.toBe(providerError);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
