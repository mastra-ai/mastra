import { isDeepStrictEqual } from 'node:util';
import type { Plugin } from '@opencode/plugin';
import type { SessionContext } from '@opencode/plugin/promise/session';
import { optionThresholds, PRESET } from '../config.js';
import type { Thresholds } from '../config.js';
import { MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS, settingsSchema } from '../rpc.js';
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

export type HostModel = SessionContext['model'];

/** Unknown limits are 0 or missing. */
export interface ModelLimit {
  context?: number;
  input?: number;
}

/** OpenCode's system prompt and tools (design plan, "Config preset"). */
const SYSTEM_AND_TOOLS_TOKENS = 30_000;

/** Growth of one step past OpenCode's compaction check: p99 about 22k (core/src/session/compaction.ts). */
const STEP_GROWTH_TOKENS = 22_000;

/** OpenCode estimates tokens from text length (`Token.estimate`), which can exceed OM's estimate. */
const ESTIMATE_SKEW = 1.15;

// OpenCode's `calculateCeiling` (core/src/session/compaction.ts).
const RESERVE_MIN = 16_000;
const RESERVE_SHARE = 0.15;

/** Mastra Code's `DEFAULT_OBS_THRESHOLD` (mastracode/sdk/src/constants.ts); the guard lowers it alone no further. */
export const GUARD_MESSAGE_FLOOR = 30_000;

export async function modelLimit(
  ctx: Plugin.Context,
  model: { providerID: string; id: string },
): Promise<ModelLimit | undefined> {
  const models = (await ctx.model.list()).data;
  return models.find(entry => entry.providerID === model.providerID && entry.id === model.id)?.limit;
}

/**
 * Assumes the default `compaction.buffer`: the plugin context cannot read config, so a larger
 * user buffer compacts earlier than the guard expects. `Infinity` for an unknown window.
 */
function compactionCeiling(limit: ModelLimit | undefined): number {
  const input = limit?.input ?? 0;
  const context = limit?.context ?? 0;
  const window = input > 0 && context > 0 ? Math.min(input, context) : input || context;
  if (window <= 0) return Number.POSITIVE_INFINITY;
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
}

/**
 * The context-window guard: both blocking points, system and tools, and one more step must fit
 * under OpenCode's compaction ceiling. Lowers `observation.messageTokens` down to
 * {@link GUARD_MESSAGE_FLOOR}, then scales both thresholds, clamped to their minimums. Undefined
 * when even the minimums do not fit; an unknown window applies no guard.
 */
export function guardThresholds(requested: Thresholds, limit: ModelLimit | undefined): Thresholds | undefined {
  const ceiling = compactionCeiling(limit);
  if (!Number.isFinite(ceiling)) return requested;
  const budget = (ceiling - STEP_GROWTH_TOKENS - SYSTEM_AND_TOOLS_TOKENS) / ESTIMATE_SKEW;
  const observationBlock = PRESET.observation.blockAfter;
  const reflectionBlock = PRESET.reflection.blockAfter;
  // Plain multipliers: no engine exists yet, and the lowering solves back from blocking point to threshold.
  const need = (messageTokens: number, observationTokens: number) =>
    observationBlock * messageTokens + reflectionBlock * observationTokens;
  if (need(requested.messageTokens, requested.observationTokens) <= budget) return requested;

  const floor = Math.min(requested.messageTokens, GUARD_MESSAGE_FLOOR);
  const lowered = Math.floor((budget - reflectionBlock * requested.observationTokens) / observationBlock);
  if (lowered >= floor) return { ...requested, messageTokens: lowered };

  const factor = budget / need(floor, requested.observationTokens);
  let messageTokens = Math.max(MIN_MESSAGE_TOKENS, Math.floor(floor * factor));
  let observationTokens = Math.max(MIN_OBSERVATION_TOKENS, Math.floor(requested.observationTokens * factor));
  // The minimum that was raised gives no room: the other threshold falls to fit the budget.
  if (need(messageTokens, observationTokens) > budget && observationTokens === MIN_OBSERVATION_TOKENS) {
    messageTokens = Math.floor((budget - reflectionBlock * MIN_OBSERVATION_TOKENS) / observationBlock);
  } else if (need(messageTokens, observationTokens) > budget) {
    observationTokens = Math.floor((budget - observationBlock * messageTokens) / reflectionBlock);
  }
  if (messageTokens < MIN_MESSAGE_TOKENS || observationTokens < MIN_OBSERVATION_TOKENS) return undefined;
  return { messageTokens, observationTokens };
}

/**
 * Computes and applies the session's thresholds as the driver does. Undefined when the window is
 * too small for memory. Call it before taking the session mutex.
 */
export async function ensureThresholds(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  model?: HostModel,
): Promise<Thresholds | undefined> {
  const requested = await requestedThresholds(runtime, ctx.storage);
  let limit: Awaited<ReturnType<typeof modelLimit>>;
  if (model !== undefined) {
    try {
      limit = await modelLimit(ctx, model);
    } catch (error) {
      warn(`Reading the limits of ${model.providerID}/${model.id} failed; the thresholds are not guarded`, error);
    }
  }
  const thresholds = guardThresholds(requested, limit);
  if (thresholds !== undefined) applyThresholds(runtime, sessionID, thresholds);
  return thresholds;
}

/**
 * The one place a session's effective thresholds are set: on its state, so `runtime.engine` picks
 * its engine, and on its status, so no status event reaches a client with thresholds of 0.
 */
export function applyThresholds(runtime: Runtime, sessionID: string, thresholds: Thresholds): void {
  const state = runtime.session(sessionID);
  state.thresholds = thresholds;
  state.recall = runtime.options.recall;
  const status = runtime.status.get(sessionID);
  if (
    status.messageThreshold === thresholds.messageTokens &&
    status.observationThreshold === thresholds.observationTokens
  ) {
    return;
  }
  runtime.status.set(sessionID, {
    messageThreshold: thresholds.messageTokens,
    observationThreshold: thresholds.observationTokens,
  });
}
