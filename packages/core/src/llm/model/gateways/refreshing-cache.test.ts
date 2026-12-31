import { describe, expect, it } from 'vitest';

import { RefreshingCache } from './refreshing-cache.js';

describe('RefreshingCache eviction', () => {
  it('keeps a key that is still downloading, so later calls share its download', async () => {
    const cache = new RefreshingCache<string, string>({ refreshAfterMs: 60_000, retryAfterMs: 1_000, maxEntries: 2 });
    let downloads = 0;
    let finish!: (value: string) => void;
    const slow = () => {
      downloads += 1;
      return new Promise<string>(resolve => (finish = resolve));
    };

    const first = cache.get('slow', slow);
    // Two other keys load while 'slow' is downloading, pushing the cache past its cap.
    await cache.get('a', async () => 'a');
    await cache.get('b', async () => 'b');
    const second = cache.get('slow', slow);
    expect(downloads).toBe(1);

    finish('slow-value');
    expect(await Promise.all([first, second])).toEqual(['slow-value', 'slow-value']);
    // The cap still holds once the download is done: the least recently used finished key was dropped.
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b')).toBe('b');
  });

  it('returns the requested key when every other key is still downloading', async () => {
    const cache = new RefreshingCache<string, string>({ refreshAfterMs: 60_000, retryAfterMs: 1_000, maxEntries: 1 });
    let finish!: (value: string) => void;
    const slow = cache.get('slow', () => new Promise<string>(resolve => (finish = resolve)));

    expect(await cache.get('b', async () => 'b')).toBe('b');

    finish('slow-value');
    expect(await slow).toBe('slow-value');
    // Once the download settles, the cap applies again and drops the least recently used key.
    expect(cache.peek('slow')).toBeUndefined();
    expect(cache.peek('b')).toBe('b');
  });
});

describe('RefreshingCache invalidation', () => {
  it('downloads again when invalidated while a download was running', async () => {
    const cache = new RefreshingCache<string, string>({ refreshAfterMs: 60_000, retryAfterMs: 1_000 });
    let downloads = 0;
    let finish!: (value: string) => void;
    const first = cache.get('k', () => {
      downloads += 1;
      return new Promise<string>(resolve => (finish = resolve));
    });

    // Credentials changed while the old list was still downloading.
    cache.invalidate('k');
    finish('before-change');
    expect(await first).toBe('before-change');

    await cache.refresh('k', async () => {
      downloads += 1;
      return 'after-change';
    });
    expect(downloads).toBe(2);
    expect(cache.peek('k')).toBe('after-change');
  });
});
