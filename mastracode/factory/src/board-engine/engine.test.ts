import { LibSQLFactoryStorage } from '@mastra/libsql';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFactorySecretEncryption } from '../secret-encryption.js';

const DEPRECATION =
  '[Mastra Factory] The dispatcher board engine is deprecated and will be removed in a future release; drop the boardEngine option to use the workflow board engine.';

/** A fresh module graph, so the once-per-process warning hasn't fired yet. */
async function freshFactory() {
  vi.resetModules();
  const [{ MastraFactory }, { createDispatcherBoardEngine }] = await Promise.all([
    import('../factory.js'),
    import('./engine.js'),
  ]);
  return { MastraFactory, createDispatcherBoardEngine };
}

async function prepared(config: Record<string, unknown> = {}) {
  const { MastraFactory } = await import('../factory.js');
  const storage = new LibSQLFactoryStorage({ id: `engine-${crypto.randomUUID()}`, url: ':memory:' });
  const factory = new MastraFactory({
    storage,
    auth: null,
    stateSecret: 'board-engine-default-test-state-secret',
    secretEncryption: createFactorySecretEncryption({ primary: { id: 'test', key: Buffer.alloc(32, 7) } }),
    ...config,
  });
  try {
    return await factory.prepare();
  } finally {
    await factory.shutdown();
    await storage.close();
  }
}

// Each test imports Factory afresh, which takes a while on a busy machine.
describe('the board engine a Factory runs on', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is the workflow engine unless the Factory names another, and warns about nothing', async () => {
    await freshFactory();
    const warn = vi.spyOn(console, 'warn');

    const args = await prepared();

    expect(Object.keys(args.workflows ?? {})).toContain('factory-board');
    expect(warn.mock.calls.map(call => String(call[0]))).not.toContain(DEPRECATION);
  });

  it('warns once per process that the dispatcher engine is deprecated, however many Factories pick it', async () => {
    const { createDispatcherBoardEngine } = await freshFactory();
    const warn = vi.spyOn(console, 'warn');

    const first = await prepared({ boardEngine: createDispatcherBoardEngine });
    await prepared({ boardEngine: createDispatcherBoardEngine });

    // The dispatcher engine keeps no records, so there's no board workflow to register.
    expect(Object.keys(first.workflows ?? {})).not.toContain('factory-board');
    expect(warn.mock.calls.filter(call => call[0] === DEPRECATION)).toHaveLength(1);
  });
});
