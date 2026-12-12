import { isDeepStrictEqual } from 'node:util';
import type { Plugin } from '@opencode/plugin';
import { optionThresholds } from '../config.js';
import type { Thresholds } from '../config.js';
import { settingsSchema } from '../rpc.js';
import type { Settings, SettingsView } from '../rpc.js';
import { warn } from './log.js';
import type { Runtime } from './runtime.js';

export type SettingsStorage = Pick<Plugin.Context['storage'], 'get' | 'set'>;

/** Undefined values are ignored, as RPC input may carry them. */
type SettingsPatch = { [Key in keyof Settings]?: Settings[Key] | undefined };

// `defaults` are the calling location's option values: the overrides are global, the options are not.
interface SettingsStore {
  /** Reads storage on the first call only, so the `context` hook can await it on every call. */
  load(storage: SettingsStorage, defaults: Settings): Promise<Settings>;
  view(defaults: Settings): SettingsView;
  /** Writes run one at a time in call order. */
  set(storage: SettingsStorage, patch: SettingsPatch, defaults: Settings): Promise<SettingsView>;
}

// One key holds every override, so a write never leaves half of a change on disk.
const STORAGE_KEY = 'settings';

// On the runtime, because each location evaluates this module and all must share one write chain.
export function settingsOf(runtime: Pick<Runtime, 'shared'>): SettingsStore {
  return runtime.shared('settings', () => createSettingsStore());
}

/**
 * The location's options with the `/memory` overrides on top, before the context-window guard. The
 * turn driver reads this on every call and writes the guarded result to `SessionState.thresholds`.
 */
export async function requestedThresholds(
  runtime: Pick<Runtime, 'options' | 'shared'>,
  storage: SettingsStorage,
): Promise<Thresholds> {
  return { ...(await settingsOf(runtime).load(storage, optionThresholds(runtime.options))) };
}

/** Stored keys that no longer parse are dropped one at a time; the others stay. */
export function createSettingsStore(): SettingsStore {
  let overrides: Partial<Settings> = {};
  let loading: Promise<void> | undefined;
  let writes: Promise<unknown> = Promise.resolve();

  const view = (defaults: Settings): SettingsView => ({
    values: { ...defaults, ...overrides },
    defaults: { ...defaults },
  });

  // A failed read is forgotten so the next call tries again.
  const read = (storage: SettingsStorage): Promise<void> => {
    loading ??= storage.get(STORAGE_KEY).then(
      stored => {
        overrides = readOverrides(stored);
      },
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    );
    return loading;
  };

  return {
    view,
    async load(storage, defaults) {
      try {
        await read(storage);
      } catch (error) {
        warn('Reading the saved memory settings failed; using the plugin options', error);
      }
      return view(defaults).values;
    },
    set(storage, patch, defaults) {
      const result = writes.then(async () => {
        // A failed read fails the write: writing without the stored keys would drop them.
        await read(storage);
        const changes = Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        ) as Partial<Settings>;
        // A key reset to its default is dropped, so a later options change reaches it. Only the
        // changed keys: another project's override may equal this project's default.
        const next = { ...overrides, ...changes };
        for (const key of Object.keys(changes) as Array<keyof Settings>) {
          if (isDeepStrictEqual(next[key], defaults[key])) delete next[key];
        }
        await storage.set(STORAGE_KEY, next);
        overrides = next;
        return view(defaults);
      });
      writes = result.catch(() => {});
      return result;
    },
  };
}

function readOverrides(stored: unknown): Partial<Settings> {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
  const shape = settingsSchema.shape;
  const valid: Partial<Settings> = {};
  for (const key of Object.keys(shape) as Array<keyof Settings>) {
    if (!Object.hasOwn(stored, key)) continue;
    const parsed = shape[key].safeParse((stored as Record<string, unknown>)[key]);
    if (parsed.success) valid[key] = parsed.data;
    else warn(`Ignoring the saved memory setting ${key}, which is not valid`);
  }
  return valid;
}
