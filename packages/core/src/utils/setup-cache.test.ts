import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraCompositeStore } from '../storage/base';
import { InMemoryDB } from '../storage/domains/inmemory-db';
import { InMemoryKnowledgeStorage } from '../storage/domains/knowledge';
import { augmentWithInit } from '../storage/storageWithInit';
import { canSharePendingPromises, keepSetupPromise } from './setup-cache';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const onWorkers = () => vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('canSharePendingPromises', () => {
  it('is true outside Cloudflare Workers', () => {
    expect(canSharePendingPromises()).toBe(true);
    vi.stubGlobal('navigator', undefined);
    expect(canSharePendingPromises()).toBe(true);
    vi.stubGlobal('navigator', { userAgent: 'Deno/2.0.0' });
    expect(canSharePendingPromises()).toBe(true);
  });

  it('is false on Cloudflare Workers', () => {
    onWorkers();
    expect(canSharePendingPromises()).toBe(false);
  });

  it('is false on Cloudflare Workers without a global navigator', () => {
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('WebSocketPair', class {});
    expect(canSharePendingPromises()).toBe(false);
  });
});

describe('keepSetupPromise', () => {
  it('keeps the pending setup promise where pending promises can be shared', async () => {
    const setup = deferred<string>();
    const keep = vi.fn();

    const result = keepSetupPromise(setup.promise, keep);

    expect(keep).toHaveBeenCalledWith(setup.promise);
    expect(result).toBe(setup.promise);
    setup.resolve('ready');
    await expect(result).resolves.toBe('ready');
  });

  it('keeps only a settled promise once setup has fulfilled on Workers', async () => {
    onWorkers();
    const setup = deferred<string>();
    const keep = vi.fn();

    const result = keepSetupPromise(setup.promise, keep);
    await Promise.resolve();
    expect(keep).not.toHaveBeenCalled();

    setup.resolve('ready');
    await expect(result).resolves.toBe('ready');
    expect(keep).toHaveBeenCalledOnce();
    const kept = keep.mock.calls[0]![0] as Promise<string>;
    expect(kept).not.toBe(setup.promise);
    await expect(kept).resolves.toBe('ready');
  });

  it('keeps nothing when setup rejects on Workers', async () => {
    onWorkers();
    const keep = vi.fn();

    await expect(keepSetupPromise(Promise.reject(new Error('boom')), keep)).rejects.toThrow('boom');
    expect(keep).not.toHaveBeenCalled();
  });
});

describe('storage setup on Workers', () => {
  it('runs init for each concurrent caller, then reuses the finished init', async () => {
    onWorkers();
    const runs: ReturnType<typeof deferred<void>>[] = [];
    const initSpy = vi.fn(() => {
      const run = deferred<void>();
      runs.push(run);
      return run.promise;
    });
    const storage = augmentWithInit({ init: initSpy, disableInit: false } as unknown as MastraCompositeStore);

    const first = storage.init();
    const second = storage.init();
    expect(initSpy).toHaveBeenCalledTimes(2);

    runs[1]!.resolve();
    await second;
    await storage.init();
    expect(initSpy).toHaveBeenCalledTimes(2);

    // The first caller's run never finishes, as when the request that started it ends.
    void first;
  });

  it('runs composite init for each concurrent caller, then reuses the finished init', async () => {
    onWorkers();
    const knowledge = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const runs: ReturnType<typeof deferred<void>>[] = [];
    const initSpy = vi.spyOn(knowledge, 'init').mockImplementation(() => {
      const run = deferred<void>();
      runs.push(run);
      return run.promise;
    });
    const store = new MastraCompositeStore({ id: 'workers-knowledge', domains: { knowledge } });

    void store.initKnowledge();
    const second = store.initKnowledge();
    await vi.waitFor(() => expect(initSpy).toHaveBeenCalledTimes(2));

    runs[1]!.resolve();
    await second;
    await store.initKnowledge();
    await store.init();
    expect(initSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps a finished Knowledge init when an older concurrent attempt fails', async () => {
    onWorkers();
    const knowledge = new InMemoryKnowledgeStorage({ db: new InMemoryDB() });
    const runs: ReturnType<typeof deferred<void>>[] = [];
    const initSpy = vi.spyOn(knowledge, 'init').mockImplementation(() => {
      if (runs.length === 2) return Promise.resolve();
      const run = deferred<void>();
      runs.push(run);
      return run.promise;
    });
    const store = new MastraCompositeStore({ id: 'workers-knowledge-failure', domains: { knowledge } });

    const first = store.initKnowledge();
    const second = store.initKnowledge();
    await vi.waitFor(() => expect(initSpy).toHaveBeenCalledTimes(2));

    runs[1]!.resolve();
    await second;
    runs[0]!.reject(new Error('boom'));
    await expect(first).rejects.toThrow('boom');

    await store.initKnowledge();
    expect(initSpy).toHaveBeenCalledTimes(2);
  });
});
