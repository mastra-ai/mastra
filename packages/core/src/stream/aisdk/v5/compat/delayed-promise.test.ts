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

  // The model error rejects the promise, abort attaches a handler
  // (`output.steps.catch`), and the terminal finish resolves the same key.
  // Each ordering must keep the original error and report nothing unhandled.
  it.each([
    {
      name: 'rejected before the first read',
      run: (delayed: DelayedPromise<unknown[]>, error: Error) => {
        delayed.reject(error);
        const handled = delayed.promise.catch(e => e);
        delayed.resolve([]);
        return handled;
      },
    },
    {
      name: 'read before rejection, then resolved twice',
      run: (delayed: DelayedPromise<unknown[]>, error: Error) => {
        const handled = delayed.promise.catch(e => e);
        delayed.reject(error);
        delayed.resolve([]);
        delayed.resolve([]);
        return handled;
      },
    },
  ])(
    'does not create an unhandled rejection when resolve follows a handled rejection: $name (#30604)',
    async ({ run }) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const delayed = new DelayedPromise<unknown[]>();
        const providerError = new Error('provider failed');

        await expect(run(delayed, providerError)).resolves.toBe(providerError);
        await new Promise(resolve => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        await expect(delayed.promise).rejects.toBe(providerError);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    },
  );

  // Stream getters such as `output.request` are read after the run settles; a
  // later finish value must still replace a rejection nobody observed.
  it('lets a later resolve replace a rejection no reader has seen', async () => {
    const delayed = new DelayedPromise<number>();
    delayed.reject(new Error('provider failed'));
    delayed.resolve(42);

    expect(await delayed.promise).toBe(42);
  });
});
