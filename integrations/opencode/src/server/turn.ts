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
import { errorLine } from './status.js';
import {
  buildMessageList,
  classifyLive,
  cloneKeys,
  continuationMessage,
  coveredCheckpoints,
  emptyList,
  fingerprint,
  gapReminders,
  guardThresholds,
  isPluginCheckpoint,
  memoryProvider,
  nextStep,
  splitContext,
  turnOpener,
  unobservedTail,
  withReminders,
} from './turn-engine.js';
import type { GapReminder } from './turn-engine.js';
import { couldBlock, failureWatch, PAUSE_MS, pauseMessage } from './turn-pause.js';
import type { EngineStatus, ModelFailure } from './turn-pause.js';
import { clearRevert, decideManaged, turnMemo } from './turn-state.js';
import type { ActorModel, LiveSource, TurnMemo } from './turn-state.js';
import { applyResult, toUnits } from './units.js';

/** What `step.prepare()` returns. */
type StepContext = Awaited<ReturnType<ReturnType<ObservationTurn['step']>['prepare']>>;

/** The status sentence while the model's window cannot hold memory. */
const TOO_SMALL_MESSAGE =
  "This model's context window is too small for memory, so memory is off while the session uses it. Switch to a model with a larger window to turn it back on.";

/**
 * Registers the `context` hook, which runs one Observational Memory step before every model call
 * of a managed session and rewrites the request with the result.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.session.hook('context', (event) => onContext(ctx, runtime, event));
  return () => registration.dispose();
};

/**
 * The `context` hook body. Never throws, because a throwing hook fails the user's execution
 * (src/host/context-request.ts): every failure is logged and the event left as safe as possible.
 */
async function onContext(ctx: Plugin.Context, runtime: Runtime, event: ContextEvent): Promise<void> {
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
    await state.mutex.run(() => runCall(ctx, runtime, event, state, memo));
  } catch (error) {
    warn(`The memory step for session ${event.sessionID} failed; the request is sent unchanged`, error);
  }
}

/** One call under the session mutex. */
async function runCall(
  ctx: Plugin.Context,
  runtime: Runtime,
  event: ContextEvent,
  state: SessionState,
  memo: TurnMemo,
): Promise<void> {
  const { sessionID } = event;
  const thresholds = guardThresholds(
    await requestedThresholds(runtime, ctx.storage),
    await cachedLimit(runtime, ctx, event.model),
  );
  if (!reportWindow(runtime, sessionID, state, memo, thresholds)) return;
  // Set before `runtime.engine`, which picks the engine by these values: without it a `/memory`
  // threshold change would never reach the session.
  state.thresholds = thresholds;
  const om = runtime.engine(sessionID);
  // A full pass over the hook's view: OpenCode sends the whole history on every call, and every
  // row has to be recognised to keep or drop its messages.
  const { units } = toUnits(event.messages);
  if (!memo.decided) await decideManaged({ ctx, runtime, sessionID, memo, om, units, thresholds });
  if (!state.managed.value) return;
  reportThresholds(runtime, sessionID, thresholds);

  const model: ActorModel = { provider: event.model.providerID, modelId: event.model.id };
  // One assistant row per model call (src/host/context-request.ts): a row first seen now came
  // from the previous call's model. The mirror ignores this for rows it already stored.
  const producer = memo.previousModel ?? model;
  for (const unit of units) if (unit.role === 'assistant') unit.model = producer;
  // The mirror reads every row in view back from storage, another full pass; it owns that read.
  const { stored, added } = await runtime.mirror.sync(sessionID, units);

  const plan = planStep(units, state, memo, new Set(added.map((message) => message.id)));
  const outcome = await runStep({ ctx, runtime, event, om, state, memo, units, stored, plan, model, thresholds });

  state.step = plan.step;
  if (plan.opener !== undefined) state.lastUserId = plan.opener.hostId;
  memo.previousModel = model;
  if (outcome !== 'aborted') {
    // The turn's maps carry to the next step; a failed save leaves them as they were.
    state.drainedPartKeys = outcome.drainedPartKeys;
    state.floorRetained = outcome.floorRetained;
  }
}

/**
 * Reports whether the model's window can hold memory, and says so in the status when that
 * changes. A window that is too small skips the call without changing the session's decision, so
 * memory comes back when the session switches to a larger model.
 */
function reportWindow(
  runtime: Runtime,
  sessionID: string,
  state: SessionState,
  memo: TurnMemo,
  thresholds: Thresholds | undefined,
): thresholds is Thresholds {
  if (thresholds === undefined) {
    if (!memo.tooSmall) {
      memo.tooSmall = true;
      runtime.status.set(sessionID, {
        managed: false,
        reason: 'error',
        lastError: { message: TOO_SMALL_MESSAGE, at: Date.now() },
      });
    }
    return false;
  }
  if (memo.tooSmall) {
    memo.tooSmall = false;
    if (memo.decided) {
      runtime.status.set(sessionID, { managed: state.managed.value, reason: state.managed.reason, lastError: undefined });
    }
  }
  return true;
}

/** The step number, live buckets and handoff state of a call. */
interface StepPlan {
  step: number;
  fingerprint: string;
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
      fingerprint: print,
      opener,
      live: new Map(prior.liveIds),
      drainedPartKeys: cloneKeys(prior.drainedPartKeys),
      floorRetained: prior.floorRetained,
    };
  }
  const restarted = state.lastUserId === undefined;
  const step = nextStep({ opener, lastUserId: state.lastUserId, previousStep: state.step, added });
  const drainedPartKeys = step === 0 ? new Map<string, Set<string>>() : state.drainedPartKeys;
  const floorRetained = step === 0 ? undefined : state.floorRetained;
  const live = classifyLive({ units, opener, step, drained: drainedPartKeys, added, restarted });
  memo.snapshot = {
    fingerprint: print,
    step,
    liveIds: new Map(live),
    drainedPartKeys: cloneKeys(drainedPartKeys),
    floorRetained,
  };
  return { step, fingerprint: print, opener, live, drainedPartKeys, floorRetained };
}

/** What a call leaves for the next one, or `aborted` when the session was interrupted. */
type StepOutcome =
  | 'aborted'
  | { drainedPartKeys: ObservationTurn['drainedPartKeys']; floorRetained: ObservationTurn['floorRetained'] };

/** What the request is rewritten from, and the work to do once it is. */
interface StepResult {
  record: ObservationTurn['record'];
  survivors: Set<string>;
  systemMessage: string[] | undefined;
  /** Status work after the step, run before the request is rewritten; its failures are logged only. */
  finish?: () => Promise<void>;
}

/** Everything one step needs. */
interface StepInput {
  ctx: Plugin.Context;
  runtime: Runtime;
  event: ContextEvent;
  om: ObservationalMemory;
  state: SessionState;
  memo: TurnMemo;
  units: UnitDraft[];
  stored: MastraDBMessage[];
  plan: StepPlan;
  model: ActorModel;
  thresholds: Thresholds;
}

/**
 * Runs the step and rewrites the event. The engine step runs, or, during a pause after a model
 * failure, filtering by the stored record when the step could block. When the step fails, the
 * request is filtered by the stored record instead. The event is rewritten last and once: a
 * failure after the step was decided is logged and never starts the fallback. An interrupt
 * leaves the event alone and reports nothing.
 */
async function runStep(input: StepInput): Promise<StepOutcome> {
  const { ctx, runtime, event, om, state, memo, units, stored, plan, model } = input;
  const { sessionID } = event;
  // Read inside the mutex: a clear or an interrupt replaces the controller while calls queue.
  const signal = state.abort.signal;
  const byId = new Map(stored.map((message) => [message.id, message]));
  const reminders = cachedReminders(memo, plan.fingerprint, units, byId);
  const watch = failureWatch(runtime.status, sessionID);
  const list = emptyList(sessionID);
  const turn = om.beginTurn({ threadId: sessionID, resourceId: resourceIdOf(sessionID), messageList: list, abortSignal: signal });
  turn.drainedPartKeys = plan.drainedPartKeys;
  turn.floorRetained = plan.floorRetained;

  // Plugin checkpoints never reach the engine: they stand in for units it observes directly.
  let copies = stored.filter((message) => !isPluginCheckpoint(message));
  const live = new Map([...plan.live].filter(([id]) => !isPluginCheckpoint(byId.get(id))));
  let result: StepResult;
  try {
    await turn.start();
    turn.memory = memoryProvider(om, sessionID);
    turn.writer = watch.writer;
    turn.requestContext = requestContextFor(sessionID);
    turn.actorModelContext = model;
    const tail = await unobservedTail(om, sessionID, turn.record.lastObservedAt, new Set(byId.keys()));
    copies = [...copies, ...tail.filter((message) => !isPluginCheckpoint(message))];
    buildMessageList({
      om,
      list,
      copies,
      live,
      record: turn.record,
      ...(plan.step > 0 && plan.floorRetained ? { floorIds: plan.floorRetained.ids } : {}),
    });
    result =
      (await pausedStep(input, turn, copies, live)) ??
      (await engineStep(input, turn, watch, () => list.get.all.db()));
  } catch (error) {
    if (signal.aborted || isAbort(error)) return 'aborted';
    const fallback = await fallbackStep(input, error, copies, live);
    if (fallback === undefined) return { drainedPartKeys: turn.drainedPartKeys, floorRetained: turn.floorRetained };
    result = fallback;
  }

  // Nothing below runs the fallback: the request is composed, status is reported, and the event
  // is rewritten as the very last step.
  let composed: { messages: HookMessage[]; system: string[] } | undefined;
  let staleRevert = false;
  try {
    const reverted = revertNote(memo, result.record);
    staleRevert = memo.revertedAt !== undefined && !reverted;
    composed = compose(event, {
      units,
      byId,
      live: plan.live,
      unobserved: om.getUnobservedMessages(copies, result.record),
      reminders,
      reverted,
      ...result,
    });
  } catch (error) {
    warn(`Composing the memory request for session ${sessionID} failed; the request is sent unchanged`, error);
  }
  try {
    await result.finish?.();
    if (staleRevert) await clearRevert(memo, sessionID, ctx.storage);
  } catch (error) {
    warn(`Reporting the memory step for session ${sessionID} failed`, error);
  }
  if (composed !== undefined) {
    event.messages = composed.messages;
    for (const text of composed.system) event.system.push(systemText(text));
  }
  return { drainedPartKeys: turn.drainedPartKeys, floorRetained: turn.floorRetained };
}

/** The engine step, with the session's pause started or ended by what it reports. */
async function engineStep(
  input: StepInput,
  turn: ObservationTurn,
  watch: ReturnType<typeof failureWatch>,
  listed: () => MastraDBMessage[],
): Promise<StepResult> {
  const { runtime, event, om, memo, plan, model } = input;
  watch.capturing = true;
  let step: StepContext;
  try {
    step = await om.getTokenCounter().runWithModelContext(model, () => turn.step(plan.step).prepare());
  } finally {
    watch.capturing = false;
  }
  const record = turn.record;
  return {
    record,
    survivors: new Set(listed().map((message) => message.id)),
    systemMessage: step.systemMessage,
    // The status store relies on the progress part arriving only here, after prepare(), under the
    // mutex.
    finish: async () => {
      settlePause(runtime, event.sessionID, memo, watch.failure);
      await progress(om, event.sessionID, turn.writer, plan.step, record, step.status);
    },
  };
}

/**
 * During a pause after a final model failure, a step that could block is replaced: buffered
 * chunks that are ready are activated, which needs no model call, and the request is filtered by
 * the record. Activation is skipped while a buffer operation is still writing a chunk, because
 * `activate()` would wait up to 60 s for it at the blocking level. Undefined when the session is
 * not paused or the step cannot block, so the engine step runs and buffers as usual.
 */
async function pausedStep(
  input: StepInput,
  turn: ObservationTurn,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
): Promise<StepResult | undefined> {
  const { event, om, state, memo, plan, model, thresholds } = input;
  if (memo.pausedUntil === undefined || Date.now() >= memo.pausedUntil) return undefined;
  const { sessionID } = event;
  const resourceId = resourceIdOf(sessionID);
  const list = turn.messageList;
  const status = await om
    .getTokenCounter()
    .runWithModelContext(model, () =>
      om.getStatus({ threadId: sessionID, resourceId, record: turn.record, messages: list.get.all.db() }),
    );
  if (!couldBlock(status, PRESET.reflection.blockAfter * thresholds.observationTokens)) return undefined;
  if (status.canActivate && !status.record.isBufferingObservation) {
    const signal = state.abort.signal;
    const activation = await om.getTokenCounter().runWithModelContext(model, () =>
      om.activate({
        abortSignal: signal,
        threadId: sessionID,
        resourceId,
        messages: list.get.all.db(),
        pendingTokens: status.pendingTokens,
        record: status.record,
        currentModel: model,
        ...(turn.writer === undefined ? {} : { writer: turn.writer }),
        messageList: list,
      }),
    );
    if (activation.activated) {
      list.removeByIds(activation.activatedMessageIds ?? [], { pruned: true });
      await om.resetBufferingState({
        threadId: sessionID,
        resourceId,
        recordId: activation.record.id,
        ...(activation.activatedMessageIds === undefined ? {} : { activatedMessageIds: activation.activatedMessageIds }),
        abortSignal: signal,
      });
    }
  }
  const filtered = await filterByRecord(om, sessionID, copies, live);
  const after = await om
    .getTokenCounter()
    .runWithModelContext(model, () =>
      om.getStatus({ threadId: sessionID, resourceId, record: filtered.record, messages: list.get.all.db() }),
    );
  return { ...filtered, finish: () => progress(om, sessionID, turn.writer, plan.step, filtered.record, after) };
}

/**
 * After the engine step failed: logs, reports in the status, and filters by the stored record.
 * Undefined when that fails too, which leaves the request unchanged.
 */
async function fallbackStep(
  input: StepInput,
  error: unknown,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
): Promise<StepResult | undefined> {
  const { runtime, event, om } = input;
  const { sessionID } = event;
  warn(`The memory step for session ${sessionID} failed; filtering by the saved observations`, error);
  runtime.status.set(sessionID, {
    lastError: {
      message: `Memory could not update before this request, so it used the saved observations. Cause: ${errorLine(messageOf(error))}. Details are in the server log.`,
      at: Date.now(),
    },
  });
  try {
    return await filterByRecord(om, sessionID, copies, live);
  } catch (fallbackError) {
    warn(`Filtering session ${sessionID} by its saved observations failed too; the request is sent unchanged`, fallbackError);
    return undefined;
  }
}

/**
 * Survivors and context from the stored record alone: units the record does not cover, plus the
 * live units, which the model has not read yet.
 */
async function filterByRecord(
  om: ObservationalMemory,
  sessionID: string,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
): Promise<StepResult> {
  const resourceId = resourceIdOf(sessionID);
  const kept = await om.pruneObserved({ threadId: sessionID, resourceId, messages: copies });
  const survivors = new Set([...kept.map((message) => message.id), ...live.keys()]);
  const record = await om.getOrCreateRecord(sessionID, resourceId);
  const systemMessage = await om.buildContextSystemMessages({ threadId: sessionID, resourceId, record });
  return { survivors, record, systemMessage };
}

/**
 * The rewritten messages and the system parts to append. Hook messages of units the step removed
 * leave; a unit with no stored copy never reached the engine and stays; a checkpoint the plugin
 * wrote stays until the units it stands in for are observed. Before the first observation
 * nothing is added, as in the processor.
 */
function compose(
  event: ContextEvent,
  input: {
    units: UnitDraft[];
    byId: ReadonlyMap<string, MastraDBMessage>;
    live: ReadonlyMap<string, LiveSource>;
    unobserved: MastraDBMessage[];
    survivors: Set<string>;
    record: ObservationTurn['record'];
    systemMessage: string[] | undefined;
    reminders: GapReminder[];
    reverted: boolean;
  },
): { messages: HookMessage[]; system: string[] } {
  const { units, byId, live, unobserved, record, systemMessage, reminders, reverted } = input;
  const survivors = new Set(input.survivors);
  // Units the engine never saw stay: one without a stored copy, and a plugin checkpoint until the
  // units it stands in for are observed.
  for (const unit of units) {
    const copy = byId.get(unit.hostId);
    if (copy === undefined || isPluginCheckpoint(copy)) survivors.add(unit.hostId);
  }
  for (const id of coveredCheckpoints({ units, stored: byId, live, unobserved })) survivors.delete(id);
  const hasObservations = Boolean(record.activeObservations);
  const context = splitContext(systemMessage, hasObservations);
  const continuation = hasObservations ? continuationMessage(context.volatile, reverted) : undefined;
  const messages = applyResult(event.messages, {
    units,
    survivingIds: survivors,
    ...(continuation === undefined ? {} : { continuation }),
  });
  return { messages: withReminders(messages, event.messages, units, reminders, survivors), system: context.system };
}

/**
 * Whether the continuation should carry the revert note. A reflection newer than the revert
 * rewrote the observations from what was kept: the record it created (`originType` `reflection`)
 * is newer than the revert, and the note no longer applies.
 */
function revertNote(memo: TurnMemo, record: ObservationTurn['record']): boolean {
  if (memo.revertedAt === undefined) return false;
  const rewritten = record.originType === 'reflection' && new Date(record.createdAt).getTime() > memo.revertedAt;
  return !rewritten;
}

/** The temporal reminders for the units in view, computed once per fingerprint. */
function cachedReminders(
  memo: TurnMemo,
  print: string,
  units: UnitDraft[],
  byId: ReadonlyMap<string, MastraDBMessage>,
): GapReminder[] {
  if (memo.gaps?.fingerprint !== print) memo.gaps = { fingerprint: print, reminders: gapReminders(units, byId, memo.timeZone) };
  return memo.gaps.reminders;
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
  status: Pick<EngineStatus, 'pendingTokens' | 'threshold' | 'effectiveObservationTokensThreshold'>,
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
    ...(writer === undefined ? {} : { writer }),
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

/** Whether `error` is an abort. */
function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** The message of an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
