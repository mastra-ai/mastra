import type { Plugin } from '@opencode/plugin';
import type { SessionContext } from '@opencode/plugin/promise/session';
import { optionThresholds, PRESET } from '../config.js';
import type { Thresholds } from '../config.js';
import { ASSUMED_WINDOW, isRatio, MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS, settingsSchema } from '../rpc.js';
import type { Settings, SettingsPatch, SettingsView } from '../rpc.js';
import { resolveRoleModel } from './agents.js';
import type { Role } from './agents.js';
import { warn } from './log.js';
import type { Runtime } from './runtime.js';

export type SettingsStorage = Pick<Plugin.Context['storage'], 'get' | 'set'>;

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
    overridden: Object.keys(overrides) as Array<keyof Settings>,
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
        // A save sticks for every project, whatever their defaults; null removes the override, so
        // each project goes back to its own option.
        const next: Partial<Settings> = { ...overrides };
        for (const [key, value] of Object.entries(patch) as Array<[keyof Settings, number | null | undefined]>) {
          if (value === null) delete next[key];
          else if (value !== undefined) next[key] = value;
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
  output?: number;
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

/** Observer or Reflector instructions (about 4,500 tokens), the previous observations and the wrapping. */
const ROLE_PROMPT_TOKENS = 10_000;

/** Room for the Observer's reply: observations run at least 5 times shorter than the messages. */
const OBSERVER_REPLY_SHARE = 0.2;

// OpenCode's output limit when the catalog has none, and its ceiling (core/src/session/model-request.ts).
// A longer reply would be cut, so an unknown Reflector caps reflection at 32,000, not Mastra Code's 40,000.
const OUTPUT_FALLBACK = 32_000;

/** Ratio-derived message threshold at most: each request can carry twice this in raw messages. */
const RATIO_MESSAGE_CEILING = 100_000;
const OUTPUT_MAX = 256_000;

function windowOf(limit: ModelLimit | undefined): number {
  const input = limit?.input ?? 0;
  const context = limit?.context ?? 0;
  return input > 0 && context > 0 ? Math.min(input, context) : input || context;
}

/**
 * Assumes the default `compaction.buffer`: the plugin context cannot read config, so a larger
 * user buffer compacts earlier than the guard expects. `Infinity` for an unknown window.
 */
function compactionCeiling(limit: ModelLimit | undefined): number {
  const window = windowOf(limit);
  if (window <= 0) return Number.POSITIVE_INFINITY;
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
}

type RoleLimits = Partial<Record<Role, ModelLimit | undefined>>;

/**
 * A session's thresholds in tokens: ratios times the session model's window, then the
 * context-window guard, then the caps of the Observer's and Reflector's models. Undefined when
 * the minimums do not fit. An unknown window counts as {@link ASSUMED_WINDOW} for ratios and caps,
 * and applies no guard.
 */
export function effectiveThresholds(
  requested: Thresholds,
  limit: ModelLimit | undefined,
  roles: RoleLimits = {},
): Thresholds | undefined {
  const window = windowOf(limit) || ASSUMED_WINDOW;
  const tokens = (value: number, min: number, max = Infinity) =>
    isRatio(value) ? Math.min(max, Math.max(min, Math.floor(value * window))) : value;
  const guarded = guardThresholds(
    {
      messageTokens: tokens(requested.messageTokens, MIN_MESSAGE_TOKENS, RATIO_MESSAGE_CEILING),
      observationTokens: tokens(requested.observationTokens, MIN_OBSERVATION_TOKENS),
    },
    limit,
  );
  if (guarded === undefined) return undefined;
  const caps = roleCaps(roles);
  const messageTokens = Math.min(guarded.messageTokens, caps.messageTokens);
  const observationTokens = Math.min(guarded.observationTokens, caps.observationTokens);
  if (messageTokens < MIN_MESSAGE_TOKENS || observationTokens < MIN_OBSERVATION_TOKENS) return undefined;
  return { messageTokens, observationTokens };
}

// The engine sends each role its largest input whole: a blocking observation gets up to blockAfter
// x messageTokens of messages; a reflection gets up to blockAfter x observationTokens and must write
// a rewrite below observationTokens, which a cut reply would pass short (reflector-runner.ts).
function roleCaps(roles: RoleLimits): Thresholds {
  const observer = roleRoom(roles.observer);
  const reflector = roleRoom(roles.reflector);
  const batch = PRESET.observation.blockAfter;
  return {
    messageTokens: Math.floor(
      Math.min(
        observer.room / (batch * (ESTIMATE_SKEW + OBSERVER_REPLY_SHARE)),
        observer.output / (batch * OBSERVER_REPLY_SHARE),
      ),
    ),
    observationTokens: Math.floor(
      Math.min(reflector.room / (PRESET.reflection.blockAfter * ESTIMATE_SKEW + 1), reflector.output),
    ),
  };
}

function roleRoom(limit: ModelLimit | undefined): { room: number; output: number } {
  const output = limit?.output ? Math.min(limit.output, OUTPUT_MAX) : OUTPUT_FALLBACK;
  return { room: (windowOf(limit) || ASSUMED_WINDOW) - ROLE_PROMPT_TOKENS, output };
}

/**
 * The context-window guard: both blocking points, system and tools, and one more step must fit
 * under OpenCode's compaction ceiling. Scales both thresholds, clamped to their minimums.
 * Undefined when even the minimums do not fit; an unknown window applies no guard.
 */
function guardThresholds(requested: Thresholds, limit: ModelLimit | undefined): Thresholds | undefined {
  const ceiling = compactionCeiling(limit);
  if (!Number.isFinite(ceiling)) return requested;
  const budget = (ceiling - STEP_GROWTH_TOKENS - SYSTEM_AND_TOOLS_TOKENS) / ESTIMATE_SKEW;
  const observationBlock = PRESET.observation.blockAfter;
  const reflectionBlock = PRESET.reflection.blockAfter;
  // Plain multipliers: no engine exists yet, and the scaling solves back from blocking point to threshold.
  const need = (messageTokens: number, observationTokens: number) =>
    observationBlock * messageTokens + reflectionBlock * observationTokens;
  if (need(requested.messageTokens, requested.observationTokens) <= budget) return requested;
  if (need(MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS) > budget) return undefined;

  // The minimum pair fits, so every exact result below is at least a minimum; the clamps only undo
  // floating-point rounding (1,100 / 1.1 floors to 999).
  const factor = budget / need(requested.messageTokens, requested.observationTokens);
  let messageTokens = Math.max(MIN_MESSAGE_TOKENS, Math.floor(requested.messageTokens * factor));
  let observationTokens = Math.max(MIN_OBSERVATION_TOKENS, Math.floor(requested.observationTokens * factor));
  if (need(messageTokens, observationTokens) > budget) {
    // The minimum that was raised gives no room: the other threshold falls to fit the budget.
    if (observationTokens === MIN_OBSERVATION_TOKENS) {
      const rest = (budget - reflectionBlock * MIN_OBSERVATION_TOKENS) / observationBlock;
      messageTokens = Math.max(MIN_MESSAGE_TOKENS, Math.floor(rest));
    } else {
      const rest = (budget - observationBlock * messageTokens) / reflectionBlock;
      observationTokens = Math.max(MIN_OBSERVATION_TOKENS, Math.floor(rest));
    }
  }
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
  const thresholds = await sessionThresholds(runtime, ctx, sessionID, model);
  if (thresholds !== undefined) applyThresholds(runtime, sessionID, thresholds);
  return thresholds;
}

/** {@link effectiveThresholds} for the session on `model`. Limits are cached per model; a failed lookup is retried. */
export async function sessionThresholds(
  runtime: Pick<Runtime, 'options' | 'shared'>,
  ctx: Plugin.Context,
  sessionID: string,
  model: { providerID: string; id: string } | undefined,
): Promise<Thresholds | undefined> {
  const requested = await requestedThresholds(runtime, ctx.storage);
  if (model === undefined) return effectiveThresholds(requested, undefined);
  const [limit, roles] = await Promise.all([
    modelLimit(runtime, ctx, model),
    roleLimits(runtime, ctx, sessionID, model),
  ]);
  return effectiveThresholds(requested, limit, roles);
}

// Per location: each project defines its own model limits and picks its own role models.
function locationCache<T>(runtime: Pick<Runtime, 'shared'>, name: string, ctx: Plugin.Context): Map<string, T> {
  const caches = runtime.shared(`mastra-om.${name}`, () => new WeakMap<Plugin.Context, Map<string, T>>());
  let cache = caches.get(ctx);
  if (cache === undefined) caches.set(ctx, (cache = new Map()));
  return cache;
}

function roleLimits(
  runtime: Pick<Runtime, 'shared'>,
  ctx: Plugin.Context,
  sessionID: string,
  model: { providerID: string; id: string },
): Promise<RoleLimits> {
  const cache = locationCache<Promise<RoleLimits>>(runtime, 'role-limits', ctx);
  const key = `${model.providerID}/${model.id}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const limitOf = async (role: Role) => modelLimit(runtime, ctx, (await resolveRoleModel(ctx, role, sessionID)).ref);
  const lookup = Promise.all([limitOf('observer'), limitOf('reflector')]).then(
    ([observer, reflector]) => {
      // A lookup that failed or found no model is not kept, so the next call tries again.
      if (observer === undefined || reflector === undefined) cache.delete(key);
      return { observer, reflector };
    },
    () => {
      cache.delete(key);
      return {};
    },
  );
  cache.set(key, lookup);
  return lookup;
}

async function modelLimit(
  runtime: Pick<Runtime, 'shared'>,
  ctx: Plugin.Context,
  model: { providerID: string; id: string },
): Promise<ModelLimit | undefined> {
  const key = `${model.providerID}/${model.id}`;
  const cache = locationCache<ModelLimit | undefined>(runtime, 'model-limits', ctx);
  if (cache.has(key)) return cache.get(key);
  try {
    const models = (await ctx.model.list()).data;
    const limit = models.find(entry => entry.providerID === model.providerID && entry.id === model.id)?.limit;
    cache.set(key, limit);
    return limit;
  } catch (error) {
    warn(`Reading the limits of ${key} failed; the thresholds are not guarded`, error);
    return undefined;
  }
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
