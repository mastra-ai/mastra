import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RefreshingCache } from './refreshing-cache.js';

const MINUTE = 60_000;

function cache(maxEntries?: number) {
  return new RefreshingCache<string, string>({
    freshUntilAgeMs: MINUTE,
    revalidateUntilAgeMs: 2 * MINUTE,
    staleIfErrorUntilAgeMs: 10 * MINUTE,
    ...(maxEntries ? { maxEntries } : {}),
  });
}

describe('RefreshingCache', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Mutations caught: a window that never ends, a blocking refresh inside the revalidate window,
  // serving the old value past it while the source answers, and no error limit.
  it('serves fresh, revalidates in the background, waits past the revalidate window, falls back only on errors', async () => {
    const c = cache();
    let answer = 'v1';
    let failing = false;
    const load = vi.fn(async () => {
      if (failing) throw new Error('down');
      return answer;
    });

    expect(await c.get('k', load)).toBe('v1');
    vi.advanceTimersByTime(MINUTE - 1);
    answer = 'v2';
    expect(await c.get('k', load)).toBe('v1');
    expect(load).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    expect(await c.get('k', load)).toBe('v1');
    expect(load).toHaveBeenCalledTimes(2);
    await vi.waitFor(async () => expect(await c.get('k', load)).toBe('v2'));
    expect(load).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(2 * MINUTE + 1);
    answer = 'v3';
    expect(await c.get('k', load)).toBe('v3');

    vi.advanceTimersByTime(2 * MINUTE + 1);
    failing = true;
    expect(await c.get('k', load)).toBe('v3');
    vi.advanceTimersByTime(8 * MINUTE);
    await expect(c.get('k', load)).rejects.toThrow('down');
  });

  // Mutation caught: an invalidated value used as the fallback for a failed load.
  it('does not fall back to a value dropped while the refresh ran', async () => {
    const c = cache();
    expect(await c.get('k', async () => 'old')).toBe('old');
    vi.advanceTimersByTime(3 * MINUTE);
    let fail!: (error: Error) => void;
    const waiting = c.get('k', () => new Promise<string>((_, reject) => (fail = reject)));
    c.invalidate();
    fail(new Error('down'));
    await expect(waiting).rejects.toThrow('down');
  });

  // Mutations caught: no eviction, evicting the entry just stored, and evicting by first store
  // instead of last store.
  it('keeps at most maxEntries values and drops the one stored longest ago', async () => {
    const c = cache(2);
    await c.get('a', async () => 'a1');
    vi.advanceTimersByTime(3 * MINUTE);
    await c.get('b', async () => 'b1');
    // Re-storing `a` makes `b` the oldest.
    expect(await c.get('a', async () => 'a2')).toBe('a2');
    await c.get('c', async () => 'c1');

    const load = vi.fn(async () => 'reloaded');
    expect(await c.get('a', load)).toBe('a2');
    expect(await c.get('c', load)).toBe('c1');
    expect(load).not.toHaveBeenCalled();
    expect(await c.get('b', load)).toBe('reloaded');
  });
});
