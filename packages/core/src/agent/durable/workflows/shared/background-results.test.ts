import { describe, expect, it, vi } from 'vitest';
import { CompletionOutcome } from './background-results';

/** A promise the test settles by hand, standing in for a publish in flight. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('CompletionOutcome', () => {
  // The run gives the call up at its limit while the result's publish is in flight: readers must get
  // that result or the fixed error, never both.
  it('sends no fallback when the outcome publish in flight reaches the stream', async () => {
    const outcome = new CompletionOutcome();
    const sending = deferred();
    const published = outcome.publish({ type: 'tool-result' }, () => sending.promise);
    const fallback = vi.fn(async () => {});

    const givingUp = outcome.abandon(fallback);
    sending.resolve();
    await Promise.all([published, givingUp]);

    expect(fallback).not.toHaveBeenCalled();
    expect(outcome.published).toBe(true);
  });

  it('sends the fallback once when the outcome publish in flight fails', async () => {
    const outcome = new CompletionOutcome();
    const sending = deferred();
    const published = outcome.publish({ type: 'tool-result' }, () => sending.promise);
    const fallback = vi.fn(async () => {});

    const givingUp = outcome.abandon(fallback);
    sending.reject(new Error('broker unavailable'));
    await expect(published).rejects.toThrow('broker unavailable');
    await givingUp;

    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('sends the fallback when only a part that is not the outcome went out', async () => {
    const outcome = new CompletionOutcome();
    await outcome.publish({ type: 'tool-call' }, async () => {});
    const fallback = vi.fn(async () => {});

    await outcome.abandon(fallback);

    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('publishes nothing more for the call once it was given up', async () => {
    const outcome = new CompletionOutcome();
    await outcome.abandon(async () => {});
    const emit = vi.fn(async () => {});

    await outcome.publish({ type: 'tool-result' }, emit);

    expect(emit).not.toHaveBeenCalled();
  });
});
