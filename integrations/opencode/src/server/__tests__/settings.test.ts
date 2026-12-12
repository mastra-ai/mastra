import type { Plugin } from '@opencode/plugin';
import { describe, expect, it } from 'vitest';
import { parseOptions } from '../../config.js';
import { MIN_MESSAGE_TOKENS } from '../../rpc.js';
import { configure, createProject } from '../project.js';
import type { Project } from '../project.js';
import { createSettingsStore, effectiveThresholds } from '../settings.js';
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

  it("keeps a saved value equal to the project's default, and removes only a reset key", async () => {
    const { storage, stored } = memoryStorage({ settings: { observationTokens: 50_000 } });
    const settings = createSettingsStore();

    await settings.set(storage, { messageTokens: 60_000, observationTokens: undefined }, defaults);
    expect(stored('settings')).toEqual({ messageTokens: 60_000, observationTokens: 50_000 });

    await settings.set(storage, { messageTokens: null }, defaults);
    expect(stored('settings')).toEqual({ observationTokens: 50_000 });
    // A later change of the plugin options reaches the key the user reset.
    const reloaded = createSettingsStore();
    await expect(reloaded.load(storage, { ...defaults, messageTokens: 70_000 })).resolves.toEqual({
      messageTokens: 70_000,
      observationTokens: 50_000,
    });
  });
});

const SMALL = { context: 200_000, output: 64_000 };
const LARGE = { context: 1_000_000, output: 128_000 };
const RATIOS = { messageTokens: 0.15, observationTokens: 0.2 };

describe('effective thresholds', () => {
  // Budget: compaction ceiling less a 22k step and 30k of system and tools, over 1.15; blocking needs
  // 2 x messages plus 1.1 x observations. Caps: a blocking observation and its reply fit the Observer,
  // a reflection and a rewrite up to the threshold fit the Reflector (64k output: 64,000).
  it.each([
    [1_000_000, SMALL, { messageTokens: 70_370, observationTokens: 64_000 }],
    // 15% of 1,000,000 is past the 100,000 ceiling on a ratio.
    [1_000_000, LARGE, { messageTokens: 100_000, observationTokens: 128_000 }],
    [400_000, SMALL, { messageTokens: 60_000, observationTokens: 64_000 }],
    [400_000, LARGE, { messageTokens: 60_000, observationTokens: 80_000 }],
    [272_000, SMALL, { messageTokens: 40_800, observationTokens: 54_400 }],
    // Budget 102,609 for a need of 104,000: both scale by 0.987.
    [200_000, SMALL, { messageTokens: 29_598, observationTokens: 39_464 }],
    [128_000, SMALL, { messageTokens: 14_247, observationTokens: 18_996 }],
    [91_000, SMALL, { messageTokens: 5_769, observationTokens: 7_692 }],
    // Budget 11,100: exactly 2 x 5,000 plus 1.1 x 1,000, the smallest window with memory.
    [80_765, SMALL, { messageTokens: 5_000, observationTokens: 1_000 }],
    [80_764, SMALL, undefined],
  ])('gives the default ratios on a %i-token window', (context, role, expected) => {
    expect(effectiveThresholds(RATIOS, { context }, { observer: role, reflector: role })).toEqual(expected);
  });

  it("lets a typed count pass the ratio's ceiling", () => {
    const roles = { observer: LARGE, reflector: LARGE };
    expect(effectiveThresholds({ ...RATIOS, messageTokens: 150_000 }, LARGE, roles)?.messageTokens).toBe(150_000);
  });

  it.each([
    // A 91k window leaves a budget of 20,000: 1.1 x 1,000 reflection, the rest over 2 for messages.
    [
      { messageTokens: 60_000, observationTokens: 2_000 },
      { context: 91_000 },
      { messageTokens: 9_450, observationTokens: 1_000 },
    ],
    // Unknown window and models: the ratios of 200,000; OpenCode's 32,000 output when the catalog has none.
    [RATIOS, undefined, { messageTokens: 30_000, observationTokens: 32_000 }],
    // 1% of 200,000 is below the minimum, which it is raised to.
    [{ ...RATIOS, messageTokens: 0.01 }, { context: 200_000 }, { messageTokens: 5_000, observationTokens: 32_000 }],
  ])('scales %j on %j', (requested, limit, expected) => {
    expect(effectiveThresholds(requested, limit)).toEqual(expected);
  });

  it("caps each project's sessions by that project's own Observer", async () => {
    const shared = new Map<string, unknown>();
    const runtime = {
      shared: <T>(key: string, init: () => T): T => (shared.has(key) ? shared : shared.set(key, init())).get(key) as T,
    };
    const model = (id: string, context: number) => ({
      providerID: 'p',
      id,
      enabled: true,
      variants: [],
      limit: { context, output: 128_000 },
    });
    const project = (observer: string) =>
      createProject(
        {
          location: { directory: `/${observer}` },
          model: { list: async () => ({ data: [model('session', 1_000_000), model('small', 200_000)] }) },
          agent: { get: async () => ({ data: { model: { providerID: 'p', id: observer } } }) },
          session: { get: async () => ({ model: { providerID: 'p', id: 'session' } }) },
          storage: memoryStorage().storage,
        } as unknown as Plugin.Context,
        parseOptions(undefined),
      );
    const thresholds = async (owner: Project) =>
      (await configure(runtime, owner, 'ses_1', { providerID: 'p', id: 'session' })).thresholds;

    await expect(thresholds(project('session'))).resolves.toMatchObject({ messageTokens: 100_000 });
    await expect(thresholds(project('small'))).resolves.toMatchObject({ messageTokens: 70_370 });
  });
});
