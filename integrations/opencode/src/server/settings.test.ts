import { describe, expect, it } from 'vitest';
import { MIN_MESSAGE_TOKENS } from '../rpc.js';
import { createSettingsStore } from './settings.js';
import type { SettingsStorage } from './settings.js';

const defaults = { messageTokens: 60_000, observationTokens: 40_000 };

/**
 * The plugin's key-value storage as OpenCode keeps it: JSON values per key. Values are copied
 * through JSON on the way in and out, so a test cannot pass by sharing an object with the store.
 */
function memoryStorage(initial: Record<string, unknown> = {}) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  let failReads = 0;
  let writeDelay = 0;
  const storage: SettingsStorage = {
    /** Reads a value, failing while reads are set to fail. */
    async get(key) {
      if (failReads > 0) {
        failReads -= 1;
        throw new Error('storage is busy');
      }
      const value = entries.get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    /** Stores a value after the configured delay; the value is serialized first, as a host would. */
    async set(key, value) {
      const serialized = JSON.stringify(value);
      if (writeDelay > 0) await new Promise((resolve) => setTimeout(resolve, writeDelay));
      entries.set(key, serialized);
    },
  };
  return {
    storage,
    /** What is stored under `key` now. */
    stored: (key: string) => {
      const value = entries.get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    /** Makes the next `count` reads fail. */
    failNextReads: (count: number) => {
      failReads = count;
    },
    /** Delays every later write by `ms`. */
    slowWrites: (ms: number) => {
      writeDelay = ms;
    },
  };
}

describe('memory settings from the /memory dialog', () => {
  it('layers a saved threshold over the plugin options and keeps the options as the reset values', async () => {
    const { storage } = memoryStorage({ settings: { messageTokens: 80_000 } });
    const settings = createSettingsStore(defaults);

    await expect(settings.load(storage)).resolves.toEqual({ messageTokens: 80_000, observationTokens: 40_000 });
    expect(settings.view()).toEqual({
      values: { messageTokens: 80_000, observationTokens: 40_000 },
      defaults,
    });
  });

  it('keeps the valid saved keys when another saved key no longer parses', async () => {
    const { storage } = memoryStorage({
      settings: { messageTokens: MIN_MESSAGE_TOKENS - 1, observationTokens: 50_000, retired: true },
    });
    const settings = createSettingsStore(defaults);

    await expect(settings.load(storage)).resolves.toEqual({ messageTokens: 60_000, observationTokens: 50_000 });
  });

  it('ignores saved settings that are not an object', async () => {
    const { storage } = memoryStorage({ settings: [80_000] });
    await expect(createSettingsStore(defaults).load(storage)).resolves.toEqual(defaults);
  });

  it('stores only the changed keys and drops a key set back to its default', async () => {
    const { storage, stored } = memoryStorage({ settings: { observationTokens: 50_000 } });
    const settings = createSettingsStore(defaults);

    await expect(settings.set(storage, { messageTokens: 90_000 })).resolves.toEqual({
      values: { messageTokens: 90_000, observationTokens: 50_000 },
      defaults,
    });
    expect(stored('settings')).toEqual({ messageTokens: 90_000, observationTokens: 50_000 });

    await settings.set(storage, { messageTokens: 60_000, observationTokens: undefined });
    expect(stored('settings')).toEqual({ observationTokens: 50_000 });
    // A later change of the plugin options reaches the key the user reset.
    const reloaded = createSettingsStore({ ...defaults, messageTokens: 70_000 });
    await expect(reloaded.load(storage)).resolves.toEqual({ messageTokens: 70_000, observationTokens: 50_000 });
  });

  it('applies two quick changes from the dialog in order without losing either', async () => {
    const { storage, stored, slowWrites } = memoryStorage();
    slowWrites(20);
    const settings = createSettingsStore(defaults);

    const [first, second] = await Promise.all([
      settings.set(storage, { messageTokens: 90_000 }),
      settings.set(storage, { observationTokens: 30_000 }),
    ]);

    expect(first.values).toEqual({ messageTokens: 90_000, observationTokens: 40_000 });
    expect(second.values).toEqual({ messageTokens: 90_000, observationTokens: 30_000 });
    expect(stored('settings')).toEqual({ messageTokens: 90_000, observationTokens: 30_000 });
  });

  it('does not overwrite saved settings it could not read, and reads them again later', async () => {
    const { storage, stored, failNextReads } = memoryStorage({ settings: { observationTokens: 50_000 } });
    const settings = createSettingsStore(defaults);
    failNextReads(2);

    // The model call goes ahead with the options.
    await expect(settings.load(storage)).resolves.toEqual(defaults);
    await expect(settings.set(storage, { messageTokens: 90_000 })).rejects.toThrow('storage is busy');
    expect(stored('settings')).toEqual({ observationTokens: 50_000 });

    await expect(settings.load(storage)).resolves.toEqual({ messageTokens: 60_000, observationTokens: 50_000 });
    await settings.set(storage, { messageTokens: 90_000 });
    expect(stored('settings')).toEqual({ messageTokens: 90_000, observationTokens: 50_000 });
  });
});
