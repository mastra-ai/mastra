import { describe, expect, it } from 'vitest';
import { MIN_MESSAGE_TOKENS } from '../../rpc.js';
import { createSettingsStore, guardThresholds } from '../settings.js';
import type { SettingsStorage } from '../settings.js';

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

    await expect(createSettingsStore().load(storage, defaults)).resolves.toEqual({
      messageTokens: 60_000,
      observationTokens: 50_000,
    });
  });

  it('stores only the changed keys and drops a key set back to its default', async () => {
    const { storage, stored } = memoryStorage({ settings: { observationTokens: 50_000 } });
    const settings = createSettingsStore();

    await settings.set(storage, { messageTokens: 90_000 }, defaults);
    expect(stored('settings')).toEqual({ messageTokens: 90_000, observationTokens: 50_000 });

    await settings.set(storage, { messageTokens: 60_000, observationTokens: undefined }, defaults);
    expect(stored('settings')).toEqual({ observationTokens: 50_000 });
    // A later change of the plugin options reaches the key the user reset.
    const reloaded = createSettingsStore();
    await expect(reloaded.load(storage, { ...defaults, messageTokens: 70_000 })).resolves.toEqual({
      messageTokens: 70_000,
      observationTokens: 50_000,
    });
  });

  it("keeps another project's override that equals the saving project's default", async () => {
    const { storage, stored } = memoryStorage();
    const settings = createSettingsStore();
    await settings.set(storage, { messageTokens: 20_000 }, defaults);
    await settings.set(storage, { observationTokens: 50_000 }, { ...defaults, messageTokens: 20_000 });
    expect(stored('settings')).toEqual({ messageTokens: 20_000, observationTokens: 50_000 });
  });

  it('lowers the message threshold when a low reflection threshold clamps to its minimum', () => {
    // A 91k window leaves a budget of 20,000: 1.1 x 1,000 reflection, the rest over 1.5 for messages.
    const guarded = guardThresholds({ messageTokens: 60_000, observationTokens: 2_000 }, { context: 91_000 });
    expect(guarded).toEqual({ messageTokens: 12_600, observationTokens: 1_000 });
  });
});
