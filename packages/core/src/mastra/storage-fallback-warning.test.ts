import { describe, expect, it, vi } from 'vitest';
import { ConsoleLogger } from '../logger';
import { InMemoryStore } from '../storage';
import { Mastra } from './index';

function storageWarnings(warn: ReturnType<typeof vi.spyOn>) {
  return warn.mock.calls.filter(([message]) => String(message).includes('No `storage` configured on Mastra'));
}

describe('Mastra in-memory storage fallback warning', () => {
  it('warns once, with the opt-in hint, when no storage is configured', async () => {
    const logger = new ConsoleLogger({ level: 'warn' });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    new Mastra({ logger });
    await Promise.resolve();

    const calls = storageWarnings(warn);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(
      'No `storage` configured on Mastra, using in-memory storage. Data is lost on restart. ' +
        'Fine for local development; for production see https://mastra.ai/docs/storage. ' +
        'To opt in and hide this warning, pass `storage: new InMemoryStore()` (import from `@mastra/core/storage`).',
    );
  });

  it('does not warn when an InMemoryStore is passed explicitly', async () => {
    const logger = new ConsoleLogger({ level: 'warn' });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    new Mastra({ logger, storage: new InMemoryStore() });
    await Promise.resolve();

    expect(storageWarnings(warn)).toHaveLength(0);
  });
});
