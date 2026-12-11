import { isDeepStrictEqual } from 'node:util';
import type { Plugin } from '@opencode/plugin';
import { optionThresholds } from '../config.js';
import { settingsSchema } from '../rpc.js';
import type { Settings, SettingsView } from '../rpc.js';
import type { Runtime, Thresholds } from './contracts.js';
import { warn } from './log.js';

/** The part of a plugin context that persists settings: the plugin's own key-value store. */
export type SettingsStorage = Pick<Plugin.Context['storage'], 'get' | 'set'>;

/** Settings to change. Undefined values are ignored, as RPC input may carry them. */
export type SettingsPatch = { [Key in keyof Settings]?: Settings[Key] | undefined };

/** The `/memory` threshold overrides over the plugin options, one per process. */
export interface SettingsStore {
  /**
   * Reads the stored overrides on the first call and resolves with the effective values. Later
   * calls resolve without touching storage, so the `context` hook can await it on every call.
   */
  load(storage: SettingsStorage): Promise<Settings>;
  /** The effective values; the option values until {@link load} has finished. */
  current(): Settings;
  view(): SettingsView;
  /** Applies and persists overrides. Writes run one at a time in call order. */
  set(storage: SettingsStorage, patch: SettingsPatch): Promise<SettingsView>;
}

// One key holds every override, so a write never leaves half of a change on disk.
const STORAGE_KEY = 'settings';

/**
 * The settings store of the runtime. It is process-wide through `runtime.shared`, because
 * OpenCode evaluates this module once per location and every location must see the same
 * overrides and queue its writes behind the same chain.
 */
export function settingsOf(runtime: Pick<Runtime, 'options' | 'shared'>): SettingsStore {
  return runtime.shared('settings', () => createSettingsStore(optionThresholds(runtime.options)));
}

/**
 * The thresholds a session asks for before the context-window guard: the options with the
 * `/memory` overrides on top. The turn driver awaits this on every call and writes the guarded
 * result to `SessionState.thresholds`, which selects the session's engine, so a settings change
 * reaches each session on its next model call.
 */
export async function requestedThresholds(
  runtime: Pick<Runtime, 'options' | 'shared'>,
  storage: SettingsStorage,
): Promise<Thresholds> {
  return { ...(await settingsOf(runtime).load(storage)) };
}

/**
 * Creates a settings store over `defaults`. Stored overrides that no longer parse are dropped one
 * key at a time, so a schema change after an update loses only the changed key.
 */
export function createSettingsStore(defaults: Settings): SettingsStore {
  let overrides: Partial<Settings> = {};
  let loading: Promise<void> | undefined;
  let writes: Promise<unknown> = Promise.resolve();

  /** The defaults with the overrides on top, as a new object a caller may keep. */
  const current = (): Settings => ({ ...defaults, ...overrides });
  /** What the dialog shows: the effective values and the values a reset goes back to. */
  const view = (): SettingsView => ({ values: current(), defaults: { ...defaults } });

  /** Reads the stored overrides once; a failed read is forgotten so the next call tries again. */
  const read = (storage: SettingsStorage): Promise<void> => {
    loading ??= storage.get(STORAGE_KEY).then(
      stored => {
        overrides = readOverrides(stored, defaults);
      },
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    );
    return loading;
  };

  return {
    current,
    view,
    /** See {@link SettingsStore.load}; a failed read leaves the options in effect for this call. */
    async load(storage) {
      try {
        await read(storage);
      } catch (error) {
        warn('Reading the saved memory settings failed; using the plugin options', error);
      }
      return current();
    },
    /** See {@link SettingsStore.set}; queued behind every earlier write of the process. */
    set(storage, patch) {
      const result = writes.then(async () => {
        // Fails the write when the read fails: writing without the stored keys would drop them.
        await read(storage);
        const changes = Object.fromEntries(
          Object.entries(patch).filter(([, value]) => value !== undefined),
        ) as Partial<Settings>;
        const next = withoutDefaults({ ...overrides, ...changes }, defaults);
        await storage.set(STORAGE_KEY, next);
        overrides = next;
        return view();
      });
      writes = result.catch(() => {});
      return result;
    },
  };
}

/** Parses each stored key on its own and drops unknown, invalid and default-valued ones. */
function readOverrides(stored: unknown, defaults: Settings): Partial<Settings> {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
  const shape = settingsSchema.shape;
  const valid: Partial<Settings> = {};
  for (const key of Object.keys(shape) as Array<keyof Settings>) {
    if (!Object.hasOwn(stored, key)) continue;
    const parsed = shape[key].safeParse((stored as Record<string, unknown>)[key]);
    if (parsed.success) valid[key] = parsed.data;
    else warn(`Ignoring the saved memory setting ${key}, which is not valid`);
  }
  return withoutDefaults(valid, defaults);
}

/**
 * Drops overrides equal to their default, so a later change of the plugin options reaches every
 * setting the user did not move away from it.
 */
function withoutDefaults(values: Partial<Settings>, defaults: Settings): Partial<Settings> {
  return Object.fromEntries(
    Object.entries(values).filter(([key, value]) => !isDeepStrictEqual(value, defaults[key as keyof Settings])),
  ) as Partial<Settings>;
}
