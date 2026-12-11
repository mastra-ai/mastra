import type { Plugin } from '@opencode/plugin';
import { PRESET } from '../config.js';
import type { ModelLimit } from '../host/compaction-ceiling.js';
import { modelLimit, systemText } from '../host/context-request.js';
import type { HostModel } from '../host/context-request.js';
import type { ContextEvent } from '../host/session-hooks.js';
import type {
  HookMessage,
  MastraDBMessage,
  ObservationalMemory,
  ObservationTurn,
  Register,
  Runtime,
  SessionState,
  Thresholds,
  UnitDraft,
} from './contracts.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { requestedThresholds } from './settings.js';
import {
  buildMessageList,
  classify,
  cloneKeys,
  continuationMessage,
  coveredCheckpoints,
  emptyList,
  fingerprint,
  guardThresholds,
  memoryProvider,
  nextStep,
  reminders,
  splitContext,
  turnOpener,
  unobservedTail,
  withReminders,
} from './turn-engine.js';
import { couldBlock, failureWatch, PAUSE_MS, pauseMessage } from './turn-pause.js';
import type { ModelFailure } from './turn-pause.js';
import { decideManaged, turnMemo } from './turn-state.js';
import type { ActorModel, LiveSource, TurnMemo } from './turn-state.js';
import { applyResult, toUnits } from './units.js';

/** How many hook durations the diagnostics keep. */
const DURATION_LIMIT = 500;

/** One `context` call's own time, for the contract test's performance report. */
export interface HookDuration {
  sessionID: string;
  /** The step number, or -1 for an unmanaged session or a failed call. */
  step: number;
  ms: number;
  /** Wall-clock start and end in epoch ms, to match calls against model requests. */
  start: number;
  end: number;
}

/**
 * Registers the `context` hook, which runs one Observational Memory step before every model call
 * of a managed session and rewrites the request with the result.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.session.hook('context', (event) => onContext(ctx, runtime, event));
  return () => registration.dispose();
};

/**
 * The `context` hook body. Never throws: a throw would fail the user's execution
 * (packages/core/src/plugin/hooks.ts), so every failure is logged and the event left as safe as
 * possible.
 */
export async function onContext(ctx: Plugin.Context, runtime: Runtime, event: ContextEvent): Promise<void> {
  const started = performance.now();
  const start = Date.now();
  let step = -1;
  try {
    const state = runtime.session(event.sessionID);
    // The model path finds the location that serves the session through this.
    state.ctx = ctx;
    if (!runtime.options.enabled) {
      reportDisabled(runtime, event.sessionID);
      return;
    }
    const memo = turnMemo(runtime, event.sessionID, state);
    if (memo.decided && !state.managed.value) return;
    step = await state.mutex.run(() => runCall(ctx, runtime, event, state, memo));
  } catch (error) {
    warn(`The memory step for session ${event.sessionID} failed; the request is sent unchanged`, error);
  } finally {
    recordDuration(runtime, { sessionID: event.sessionID, step, ms: performance.now() - started, start, end: Date.now() });
  }
}

/** One call under the session mutex. Returns the step number, or -1 when the session is unmanaged. */
async function runCall(
  ctx: Plugin.Context,
  runtime: Runtime,
  event: ContextEvent,
  state: SessionState,
  memo: TurnMemo,
): Promise<number> {
  const { sessionID } = event;
  // Set before `runtime.engine`, which picks the engine by these values: without it a `/memory`
  // threshold change would never reach the session.
  state.thresholds = guardThresholds(
    await requestedThresholds(runtime, ctx.storage),
    await cachedLimit(runtime, ctx, event.model),
  );
  const om = runtime.engine(sessionID);
  const { units } = toUnits(event.messages);
  if (!memo.decided) {
    await decideManaged({ ctx, runtime, sessionID, memo, om, units, thresholds: state.thresholds });
  }
  if (!state.managed.value) return -1;
  reportThresholds(runtime, sessionID, state.thresholds);

  const model: ActorModel = { provider: event.model.providerID, modelId: event.model.id };
  // OpenCode writes one assistant row per model call, so a row first seen now came from the
  // previous call's model. The mirror ignores this for rows it already stored.
  const producer = memo.previousModel ?? model;
  for (const unit of units) if (unit.role === 'assistant') unit.model = producer;
  const { stored, added } = await runtime.mirror.sync(sessionID, units);

  const plan = planStep(units, state, memo, new Set(added.map((message) => message.id)));
  const outcome = await runEngine({ runtime, event, om, state, memo, units, stored, plan, model });

  state.step = plan.step;
  if (plan.opener !== undefined) state.lastUserId = plan.opener.hostId;
  memo.previousModel = model;
  if (outcome !== 'aborted') {
    // The turn's maps carry to the next step; a failed save leaves them as they were.
    state.drainedPartKeys = outcome.drainedPartKeys;
    state.floorRetained = outcome.floorRetained;
  }
  return plan.step;
}

/** The step number and live buckets of a call. */
interface StepPlan {
  step: number;
  opener: UnitDraft | undefined;
  live: Map<string, LiveSource>;
  drainedPartKeys: ObservationTurn['drainedPartKeys'];
  floorRetained: ObservationTurn['floorRetained'];
}

/**
 * Numbers the step and picks the handoff state. An identical list is a retry and starts from the
 * snapshot taken before its first attempt; step 0 starts with no drained parts and no floor, as
 * the processor's new turn does; later steps carry what the previous step left.
 */
function planStep(units: UnitDraft[], state: SessionState, memo: TurnMemo, added: ReadonlySet<string>): StepPlan {
  const print = fingerprint(units);
  const opener = turnOpener(units);
  const prior = memo.snapshot;
  if (prior !== undefined && prior.fingerprint === print) {
    return {
      step: prior.step,
      opener,
      live: new Map(prior.liveIds),
      drainedPartKeys: cloneKeys(prior.drainedPartKeys),
      floorRetained: prior.floorRetained,
    };
  }
  const step = nextStep({ opener, lastUserId: state.lastUserId, previousStep: state.step, added });
  const drainedPartKeys = step === 0 ? new Map<string, Set<string>>() : state.drainedPartKeys;
  const floorRetained = step === 0 ? undefined : state.floorRetained;
  const live = classify(units, opener, step, drainedPartKeys);
  memo.snapshot = {
    fingerprint: print,
    step,
    liveIds: new Map(live),
    drainedPartKeys: cloneKeys(drainedPartKeys),
    floorRetained,
  };
  return { step, opener, live, drainedPartKeys, floorRetained };
}

/** What a call leaves for the next one, or `aborted` when the session was interrupted. */
type EngineOutcome =
  | 'aborted'
  | { drainedPartKeys: ObservationTurn['drainedPartKeys']; floorRetained: ObservationTurn['floorRetained'] };

/**
 * Runs the engine step and rewrites the event. While the session is paused after a model failure,
 * a step that could block is replaced by filtering on the stored record. When the step fails,
 * the request is filtered by the stored record too; when that fails as well, the event stays as
 * it was. An interrupt leaves the event alone and reports nothing.
 */
async function runEngine(input: {
  runtime: Runtime;
  event: ContextEvent;
  om: ObservationalMemory;
  state: SessionState;
  memo: TurnMemo;
  units: UnitDraft[];
  stored: MastraDBMessage[];
  plan: StepPlan;
  model: ActorModel;
}): Promise<EngineOutcome> {
  const { runtime, event, om, state, memo, units, stored, plan, model } = input;
  const { sessionID } = event;
  const signal = state.abort.signal;
  const byId = new Map(stored.map((message) => [message.id, message]));
  const gaps = reminders(event.messages, units, byId, memo.timeZone);
  const resourceId = resourceIdOf(sessionID);
  const watch = failureWatch(runtime.status, sessionID);

  const messageList = emptyList(sessionID);
  const turn = om.beginTurn({ threadId: sessionID, resourceId, messageList, abortSignal: signal });
  turn.drainedPartKeys = plan.drainedPartKeys;
  turn.floorRetained = plan.floorRetained;
  let copies: MastraDBMessage[] = stored;
  /** Filters by what the stored record covers, without running the engine step. */
  const byRecord = async () => {
    const filtered = await filterByRecord(om, sessionID, copies, plan.live);
    inject(event, { units, byId, gaps, ...filtered });
    return filtered.record;
  };
  try {
    await turn.start();
    turn.memory = memoryProvider(om, sessionID);
    turn.writer = watch.writer;
    turn.requestContext = requestContextFor(sessionID);
    turn.actorModelContext = model;
    const tail = await unobservedTail(om, sessionID, turn.record.lastObservedAt, new Set(byId.keys()));
    copies = [...stored, ...tail];
    buildMessageList(messageList, copies, plan.live);

    if (memo.pausedUntil !== undefined && Date.now() < memo.pausedUntil) {
      const status = await om
        .getTokenCounter()
        .runWithModelContext(model, () =>
          om.getStatus({ threadId: sessionID, resourceId, record: turn.record, messages: messageList.get.all.db() }),
        );
      const reflectionBlockAt = PRESET.reflection.blockAfter * (state.thresholds?.observationTokens ?? 0);
      if (couldBlock(status, reflectionBlockAt)) {
        const record = await byRecord();
        await progress(om, sessionID, turn.writer, plan.step, record, status);
        // Nothing was drained, so the live units stay unread for the next step.
        return { drainedPartKeys: plan.drainedPartKeys, floorRetained: plan.floorRetained };
      }
    }

    watch.capturing = true;
    let step: Awaited<ReturnType<ReturnType<ObservationTurn['step']>['prepare']>>;
    try {
      step = await om.getTokenCounter().runWithModelContext(model, () => turn.step(plan.step).prepare());
    } finally {
      watch.capturing = false;
    }
    const record = turn.record;
    const survivors = new Set(messageList.get.all.db().map((message) => message.id));
    inject(event, { units, byId, survivors, record, systemMessage: step.systemMessage, gaps });
    settlePause(runtime, sessionID, memo, watch.failure);
    // The status store relies on this part arriving only here, after prepare(), under the mutex.
    await progress(om, sessionID, turn.writer, plan.step, record, step.status);
    return { drainedPartKeys: turn.drainedPartKeys, floorRetained: turn.floorRetained };
  } catch (error) {
    if (signal.aborted || isAbort(error)) return 'aborted';
    warn(`The memory step for session ${sessionID} failed; filtering by the stored observations`, error);
    runtime.status.set(sessionID, {
      lastError: { message: `The memory step failed: ${messageOf(error)}`, at: Date.now() },
    });
    try {
      await byRecord();
    } catch (fallbackError) {
      warn(
        `Filtering session ${sessionID} by its stored observations failed too; the request is sent unchanged`,
        fallbackError,
      );
    }
    return { drainedPartKeys: turn.drainedPartKeys, floorRetained: turn.floorRetained };
  }
}

/**
 * Survivors and context from the stored record alone: units the record does not cover, plus the
 * live units, which the model has not answered yet.
 */
async function filterByRecord(
  om: ObservationalMemory,
  sessionID: string,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
) {
  const resourceId = resourceIdOf(sessionID);
  const kept = await om.pruneObserved({ threadId: sessionID, resourceId, messages: copies });
  const survivors = new Set([...kept.map((message) => message.id), ...live.keys()]);
  const record = await om.getOrCreateRecord(sessionID, resourceId);
  const systemMessage = await om.buildContextSystemMessages({ threadId: sessionID, resourceId, record });
  return { survivors, record, systemMessage };
}

/**
 * Saves the pending token count and emits the engine's progress part, as the processor does after
 * `prepare()` (packages/memory/src/processors/observational-memory/processor.ts). The count is
 * only a fallback for a later read, so a failed write is logged and ignored.
 */
async function progress(
  om: ObservationalMemory,
  sessionID: string,
  writer: ObservationTurn['writer'],
  stepNumber: number,
  record: ObservationTurn['record'],
  status: { pendingTokens: number; threshold: number; effectiveObservationTokensThreshold: number },
): Promise<void> {
  await om
    .getStorage()
    .setPendingMessageTokens(record.id, status.pendingTokens)
    .catch((error: unknown) => warn('Saving the pending token count failed', error));
  await om.emitProgress({
    record,
    stepNumber,
    pendingTokens: status.pendingTokens,
    threshold: status.threshold,
    effectiveObservationTokensThreshold: status.effectiveObservationTokensThreshold,
    currentObservationTokens: record.observationTokenCount ?? 0,
    writer,
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
  });
}

/**
 * Starts a pause after a final model failure in a blocking call, and ends an expired pause once a
 * step ran without one. The status says why memory stops observing and until when.
 */
function settlePause(runtime: Runtime, sessionID: string, memo: TurnMemo, failure: ModelFailure | undefined): void {
  const now = Date.now();
  if (failure !== undefined) {
    memo.pausedUntil = now + PAUSE_MS;
    runtime.status.set(sessionID, { lastError: { message: pauseMessage(memo.pausedUntil, failure, memo.timeZone), at: now } });
    return;
  }
  if (memo.pausedUntil !== undefined && now >= memo.pausedUntil) {
    delete memo.pausedUntil;
    runtime.status.set(sessionID, { lastError: undefined });
  }
}

/**
 * Rewrites the request: drops the hook messages of units the engine removed, appends the
 * instructions and observation chunks to the system parts, and adds the continuation message
 * and temporal reminders. Before the first observation nothing is added, as in the processor.
 *
 * A unit with no stored copy never reached the engine, so it stays. A checkpoint the plugin
 * wrote leaves once the observations cover it.
 */
function inject(
  event: ContextEvent,
  input: {
    units: UnitDraft[];
    byId: ReadonlyMap<string, MastraDBMessage>;
    survivors: Set<string>;
    record: { activeObservations?: string | null; lastObservedAt?: Date };
    systemMessage: string[] | undefined;
    gaps: ReturnType<typeof reminders>;
  },
): void {
  const { units, byId, survivors, record, systemMessage, gaps } = input;
  for (const unit of units) if (!byId.has(unit.hostId)) survivors.add(unit.hostId);
  for (const id of coveredCheckpoints(units, byId, record.lastObservedAt)) survivors.delete(id);
  const hasObservations = Boolean(record.activeObservations);
  const context = splitContext(systemMessage, hasObservations);
  const continuation: HookMessage | undefined = hasObservations ? continuationMessage(context.volatile) : undefined;
  const messages = applyResult(event.messages, {
    units,
    survivingIds: survivors,
    ...(continuation === undefined ? {} : { continuation }),
  });
  event.messages = withReminders(messages, gaps, survivors);
  for (const text of context.system) event.system.push(systemText(text));
}

/** Model limits by `provider/model`; they do not change while the server runs. */
function limits(runtime: Runtime): Map<string, ModelLimit | undefined> {
  return runtime.shared('mastra-om.turn.limits', () => new Map<string, ModelLimit | undefined>());
}

/** The model's limits, looked up once per model. A failed lookup applies no guard and is retried next call. */
async function cachedLimit(runtime: Runtime, ctx: Plugin.Context, model: HostModel): Promise<ModelLimit | undefined> {
  const key = `${model.providerID}/${model.id}`;
  const cache = limits(runtime);
  if (cache.has(key)) return cache.get(key);
  try {
    const limit = await modelLimit(ctx, model);
    cache.set(key, limit);
    return limit;
  } catch (error) {
    warn(`Reading the limits of ${key} failed; the thresholds are not guarded on this call`, error);
    return undefined;
  }
}

/** Shows the effective thresholds in the status when they change. */
function reportThresholds(runtime: Runtime, sessionID: string, thresholds: Thresholds): void {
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

/** Marks the session unmanaged because the options turn memory off, once. */
function reportDisabled(runtime: Runtime, sessionID: string): void {
  if (runtime.status.get(sessionID).reason !== 'disabled') {
    runtime.status.set(sessionID, { managed: false, reason: 'disabled' });
  }
}

/** The process-wide list of recent hook durations. */
export function hookDurations(runtime: Runtime): HookDuration[] {
  return runtime.shared('mastra-om.turn.durations', () => [] as HookDuration[]);
}

/** Records one hook duration, keeping the newest ones. */
function recordDuration(runtime: Runtime, entry: HookDuration): void {
  const list = hookDurations(runtime);
  list.push(entry);
  if (list.length > DURATION_LIMIT) list.splice(0, list.length - DURATION_LIMIT);
}

/** Whether `error` is a cancellation rather than a failure. */
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** The message of an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
