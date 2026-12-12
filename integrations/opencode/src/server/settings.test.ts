import { describe, expect, it } from 'vitest';
import { MIN_MESSAGE_TOKENS } from '../rpc.js';
import { createSettingsStore } from './settings.js';
import type { SettingsStorage } from './settings.js';

const defaults = { messageTokens: 60_000, observationTokens: 40_000 };

// JSON in and out, so a test cannot pass by sharing an object with the store.
function memoryStorage(initial: Record<string, unknown> = {}) {
  const entries = new Map(Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]));
  const read = (key: string) => {
    const value = entries.get(key);
    return value === undefined ? undefined : JSON.parse(value);
  };
  const storage: SettingsStorage = {
    get: async key => read(key),
    set: async (key, value) => void entries.set(key, JSON.stringify(value)),
  };
  return { storage, stored: read };
}

describe('memory settings from the /memory dialog', () => {
  it('keeps the valid saved keys over the options when another saved key no longer parses', async () => {
    const { storage } = memoryStorage({
      settings: { messageTokens: MIN_MESSAGE_TOKENS - 1, observationTokens: 50_000, retired: true },
    });

    await expect(createSettingsStore(defaults).load(storage)).resolves.toEqual({
      messageTokens: 60_000,
      observationTokens: 50_000,
    });
  });

  it('stores only the changed keys and drops a key set back to its default', async () => {
    const { storage, stored } = memoryStorage({ settings: { observationTokens: 50_000 } });
    const settings = createSettingsStore(defaults);

    await settings.set(storage, { messageTokens: 90_000 });
    expect(stored('settings')).toEqual({ messageTokens: 90_000, observationTokens: 50_000 });

    await settings.set(storage, { messageTokens: 60_000, observationTokens: undefined });
    expect(stored('settings')).toEqual({ observationTokens: 50_000 });
    // A later change of the plugin options reaches the key the user reset.
    const reloaded = createSettingsStore({ ...defaults, messageTokens: 70_000 });
    await expect(reloaded.load(storage)).resolves.toEqual({ messageTokens: 70_000, observationTokens: 50_000 });
  });
});
