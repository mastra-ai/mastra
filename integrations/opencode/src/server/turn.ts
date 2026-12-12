import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionContext, SessionRequestMessage } from '@opencode/plugin/promise/session';
import type { Thresholds } from '../config.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import type { Cleanup, ObservationTurn, Runtime, SessionState } from './runtime.js';
import { requestedThresholds } from './settings.js';
import { errorLine } from './status.js';
import {
  buildMessageList,
  classifyLive,
  cloneKeys,
  continuationMessage,
  couldBlock,
  coveredCheckpoints,
  emptyList,
  failureWatch,
  fingerprint,
  gapReminders,
  guardThresholds,
  isPluginCheckpoint,
  modelLimit,
  previousReplyUnfinished,
  memoryProvider,
  nextStep,
  PAUSE_MS,
  pauseMessage,
  splitContext,
  systemText,
  turnOpener,
  unobservedTail,
  withReminders,
} from './turn-engine.js';
import type { CachedReminders, EngineStatus, HostModel, ModelFailure, ModelLimit } from './turn-engine.js';
import { clearRevert, decideManaged, turnMemo } from './turn-state.js';
import type { ActorModel, LiveSource, TurnMemo } from './turn-state.js';
import { applyResult, toUnits } from './units.js';
import type { UnitDraft } from './units.js';

type StepContext = Awaited<ReturnType<ReturnType<ObservationTurn['step']>['prepare']>>;

const TOO_SMALL_MESSAGE =
  "This model's context window is too small for memory, so memory is off while the session uses this model. Switch to a model with a larger context window to turn it back on.";

/** Registers the `context` hook: one memory step before every model call of a managed session. */
export async function register(ctx: Plugin.Context, runtime: Runtime): Promise<Cleanup> {
  const registration = await ctx.session.hook('context', event => onContext(ctx, runtime, event));
  return () => registration.dispose();
}

// Never throws: a throwing hook fails the user's execution (core/src/plugin/hooks.ts).
async function onContext(ctx: Plugin.Context, runtime: Runtime, event: SessionContext): Promise<void> {
  try {
    const state = runtime.session(event.sessionID);
    // The model path finds the session's location through this.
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

// Coverage rules:
// - Engine list: unobserved copies plus the retention floor; never plugin checkpoints (buildMessageList).
// - Live (unread, protected): units new to the mirror, the turn's undrained units, the newest tool
//   step after a restart (classifyLive); after a reply that did not complete, the previous call's
//   live units again, except model text (previousReplyUnfinished).
// - Read: drained parts plus units a finished step after step 0 sent as live (TurnMemo.readIds).
// - Dropped after the step: listed units the record covers, unless live or floor-kept (stillUnobserved).
// - Kept in the request: survivors, live units, units with no stored copy, plugin checkpoints
//   until older units are observed (compose, coveredCheckpoints).

async function runCall(
  ctx: Plugin.Context,
  runtime: Runtime,
  event: SessionContext,
  state: SessionState,
  memo: TurnMemo,
): Promise<void> {
  const { sessionID } = event;
  const thresholds = guardThresholds(
    await requestedThresholds(runtime, ctx.storage),
    await cachedLimit(runtime, ctx, event.model),
  );
  if (!reportWindow(runtime, sessionID, state, memo, thresholds)) return;
  // Before `runtime.engine`, which picks the engine by these values.
  state.thresholds = thresholds;
  state.recall = runtime.options.recall;
  const om = runtime.engine(sessionID);
  const { units } = toUnits(event.messages);
  if (!memo.decided) await decideManaged({ ctx, runtime, sessionID, memo, om, units });
  if (!state.managed.value) return;
  reportThresholds(runtime, sessionID, thresholds);

  const model: ActorModel = { provider: event.model.providerID, modelId: event.model.id };
  // A row first seen now came from the previous call's model.
  const producer = memo.previousModel ?? model;
  for (const unit of units) if (unit.role === 'assistant') unit.model = producer;
  const { stored, added } = await runtime.mirror.sync(sessionID, units);

  const plan = planStep(units, state, memo, new Set(added.map(message => message.id)));
  const outcome = await runStep({ ctx, runtime, event, om, state, memo, units, stored, plan, model });

  state.step = plan.step;
  if (plan.opener !== undefined) state.lastUserId = plan.opener.hostId;
  memo.previousModel = model;
  if (outcome !== 'aborted') {
    state.drainedPartKeys = outcome.drainedPartKeys;
    state.floorRetained = outcome.floorRetained;
    memo.readIds = plan.step === 0 ? new Set() : new Set([...plan.read, ...plan.live.keys()]);
  }
  // Also after an abort, so the next call can revive what it sent.
  memo.lastLive = new Map(plan.live);
  memo.lastViewIds = new Set(units.map(unit => unit.hostId));
}

// A window too small skips the call but keeps the session's decision, so a larger model restores memory.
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
    // An undecided session is decided later in this call.
    runtime.status.set(sessionID, {
      lastError: undefined,
      ...(memo.decided ? { managed: state.managed.value, reason: state.managed.reason } : { reason: undefined }),
    });
  }
  return true;
}

interface StepPlan {
  step: number;
  fingerprint: string;
  opener: UnitDraft | undefined;
  live: Map<string, LiveSource>;
  drainedPartKeys: ObservationTurn['drainedPartKeys'];
  floorRetained: ObservationTurn['floorRetained'];
  read: Set<string>;
}

// OpenCode runs the hook again with the same messages on a retry (core/src/session/runner/llm.ts),
// so an identical list is a retry and restores the snapshot taken before its first attempt.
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
      read: new Set(prior.readIds),
    };
  }
  const restarted = state.lastUserId === undefined;
  const step = nextStep({ opener, lastUserId: state.lastUserId, previousStep: state.step, added });
  const drainedPartKeys = step === 0 ? new Map<string, Set<string>>() : state.drainedPartKeys;
  const floorRetained = step === 0 ? undefined : state.floorRetained;
  const read = step === 0 ? new Set<string>() : new Set(memo.readIds);
  const live = classifyLive({ units, opener, step, drained: drainedPartKeys, read, added, restarted });
  const interrupted = memo.interrupted === true;
  memo.interrupted = false;
  if (previousReplyUnfinished(units, memo.lastViewIds, interrupted)) {
    const byId = new Map(units.map(unit => [unit.hostId, unit]));
    for (const [id, source] of memo.lastLive ?? []) {
      const unit = byId.get(id);
      if (unit === undefined) continue;
      if (unit.role === 'assistant' && !unit.parts.some(part => part.type === 'tool-invocation')) continue;
      read.delete(id);
      live.set(id, source);
    }
  }
  memo.snapshot = {
    fingerprint: print,
    step,
    liveIds: new Map(live),
    drainedPartKeys: cloneKeys(drainedPartKeys),
    floorRetained,
    readIds: new Set(read),
  };
  return { step, fingerprint: print, opener, live, drainedPartKeys, floorRetained, read };
}

type StepOutcome =
  'aborted' | { drainedPartKeys: ObservationTurn['drainedPartKeys']; floorRetained: ObservationTurn['floorRetained'] };

interface StepResult {
  record: ObservationTurn['record'];
  survivors: Set<string>;
  systemMessage: string[] | undefined;
  finish?: () => Promise<void>;
}

interface StepInput {
  ctx: Plugin.Context;
  runtime: Runtime;
  event: SessionContext;
  om: ObservationalMemory;
  state: SessionState;
  memo: TurnMemo;
  units: UnitDraft[];
  stored: MastraDBMessage[];
  plan: StepPlan;
  model: ActorModel;
}

async function runStep(input: StepInput): Promise<StepOutcome> {
  const { runtime, event, om, state, memo, units, stored, plan } = input;
  const { sessionID } = event;
  // The hook gets no abort signal (`SessionContext`). Read inside the mutex: a clear or an
  // interrupt replaces the controller while calls queue.
  const signal = state.abort.signal;
  const byId = new Map(stored.map(message => [message.id, message]));
  const watch = failureWatch(runtime.status, sessionID);
  const list = emptyList(sessionID);
  const turn = om.beginTurn({
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    messageList: list,
    abortSignal: signal,
  });
  turn.drainedPartKeys = plan.drainedPartKeys;
  turn.floorRetained = plan.floorRetained;

  const decided = await decideStep(input, turn, watch, byId);
  if (decided === 'aborted') return 'aborted';
  if (decided.result !== undefined) {
    const reminders = cachedReminders(memo, plan.fingerprint, units, byId);
    await rewrite(input, decided.result, decided.copies, byId, reminders);
  }
  return { drainedPartKeys: turn.drainedPartKeys, floorRetained: turn.floorRetained };
}

// `result` is unset when even the fallback failed, which leaves the request unchanged.
async function decideStep(
  input: StepInput,
  turn: ObservationTurn,
  watch: ReturnType<typeof failureWatch>,
  byId: ReadonlyMap<string, MastraDBMessage>,
): Promise<'aborted' | { result?: StepResult; copies: MastraDBMessage[] }> {
  const { event, om, state, stored, plan, model } = input;
  const { sessionID } = event;
  const signal = turn.abortSignal ?? state.abort.signal;
  let copies = stored;
  try {
    await turn.start();
    turn.memory = memoryProvider(om, sessionID);
    turn.writer = watch.writer;
    turn.requestContext = requestContextFor(sessionID);
    turn.actorModelContext = model;
    copies = [...stored, ...(await unobservedTail(om, sessionID, turn.record.lastObservedAt, new Set(byId.keys())))];
    const list = turn.messageList;
    buildMessageList({
      om,
      list,
      copies,
      live: plan.live,
      record: turn.record,
      ...(plan.step > 0 && plan.floorRetained ? { floorIds: plan.floorRetained.ids } : {}),
    });
    const result =
      (await pausedStep(input, turn, copies)) ?? (await engineStep(input, turn, watch, () => list.get.all.db()));
    return { result, copies };
  } catch (error) {
    if (signal.aborted || isAbort(error)) return 'aborted';
    const result = await fallbackStep(input, error, copies);
    return result === undefined ? { copies } : { result, copies };
  }
}

// The event is rewritten last, so a failure in composing or reporting never half-rewrites it or
// starts the fallback. Uses the plan's live map, plugin checkpoints included.
async function rewrite(
  input: StepInput,
  result: StepResult,
  copies: MastraDBMessage[],
  byId: ReadonlyMap<string, MastraDBMessage>,
  reminders: CachedReminders,
): Promise<void> {
  const { ctx, event, om, memo, units, plan } = input;
  const { sessionID } = event;
  let composed: { messages: SessionRequestMessage[]; system: string[] } | undefined;
  let staleRevert = false;
  try {
    const reverted = revertNote(memo, result.record);
    staleRevert = memo.revertedAt !== undefined && !reverted;
    composed = compose(event, {
      units,
      byId,
      live: plan.live,
      unobserved: () => om.getUnobservedMessages(copies, result.record),
      reminders,
      reverted,
      stripGroups: !input.runtime.options.recall,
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
}

// The engine's cleanup removes only ids it was told were observed, so a unit an activation covered
// by cursor alone would stay one more step and be sent raw and as observations.
function stillUnobserved(
  om: ObservationalMemory,
  listed: MastraDBMessage[],
  record: ObservationTurn['record'],
  live: ReadonlyMap<string, LiveSource>,
  floor: ObservationTurn['floorRetained'],
): Set<string> {
  const unobserved = new Set(om.getUnobservedMessages(listed, record).map(message => message.id));
  const kept = new Set(floor?.ids ?? []);
  return new Set(listed.map(message => message.id).filter(id => unobserved.has(id) || live.has(id) || kept.has(id)));
}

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
    survivors: stillUnobserved(om, listed(), record, plan.live, turn.floorRetained),
    systemMessage: step.systemMessage,
    // The status store relies on the progress part arriving only after prepare(), under the mutex.
    finish: async () => {
      settlePause(runtime, event.sessionID, memo, watch.failure);
      await reportProgress(runtime, om, event.sessionID, record, step.status, plan.step);
    },
  };
}

// During a pause, a step that could block only activates ready chunks (no model call) and filters
// by the record. Skipped while a chunk is being written: `activate()` would wait up to 60 s.
async function pausedStep(
  input: StepInput,
  turn: ObservationTurn,
  copies: MastraDBMessage[],
): Promise<StepResult | undefined> {
  const { event, om, state, memo, plan, model } = input;
  if (memo.pausedUntil === undefined || Date.now() >= memo.pausedUntil) return undefined;
  const { sessionID } = event;
  const resourceId = resourceIdOf(sessionID);
  const list = turn.messageList;
  const status = await om
    .getTokenCounter()
    .runWithModelContext(model, () =>
      om.getStatus({ threadId: sessionID, resourceId, record: turn.record, messages: list.get.all.db() }),
    );
  if (!couldBlock(status, om.getReflectionConfig().blockAfter)) return undefined;
  // Known limit: a stale flag skips activation for the rest of the pause (`isOpActiveInProcess` is not exported).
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
        ...(activation.activatedMessageIds === undefined
          ? {}
          : { activatedMessageIds: activation.activatedMessageIds }),
        abortSignal: signal,
      });
    }
  }
  const filtered = await filterByRecord(om, sessionID, copies, plan.live);
  const after = await om
    .getTokenCounter()
    .runWithModelContext(model, () =>
      om.getStatus({ threadId: sessionID, resourceId, record: filtered.record, messages: list.get.all.db() }),
    );
  return { ...filtered, finish: () => reportProgress(input.runtime, om, sessionID, filtered.record, after, plan.step) };
}

async function fallbackStep(
  input: StepInput,
  error: unknown,
  copies: MastraDBMessage[],
): Promise<StepResult | undefined> {
  const { runtime, event, om, plan } = input;
  const { sessionID } = event;
  warn(`The memory step for session ${sessionID} failed; filtering by the saved observations`, error);
  runtime.status.set(sessionID, {
    lastError: {
      message: `Memory could not update before this request, so it used the saved observations. Cause: ${errorLine(messageOf(error)).replace(/\.+$/, '')}. Details are in the server log.`,
      at: Date.now(),
    },
  });
  try {
    return await filterByRecord(om, sessionID, copies, plan.live);
  } catch (fallbackError) {
    warn(
      `Filtering session ${sessionID} by its saved observations failed too; the request is sent unchanged`,
      fallbackError,
    );
    return undefined;
  }
}

async function filterByRecord(
  om: ObservationalMemory,
  sessionID: string,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
): Promise<StepResult> {
  const resourceId = resourceIdOf(sessionID);
  const kept = await om.pruneObserved({ threadId: sessionID, resourceId, messages: copies });
  const survivors = new Set([...kept.map(message => message.id), ...live.keys()]);
  const record = await om.getOrCreateRecord(sessionID, resourceId);
  const systemMessage = await om.buildContextSystemMessages({ threadId: sessionID, resourceId, record });
  return { survivors, record, systemMessage };
}

// Live units stay whatever the step did: the engine's step-0 filter drops a fully observed marker
// message even when it is in flight. Before the first observation nothing is added, unlike Mastra
// Code, which sends about 1,400 tokens of recall instructions from the first request.
function compose(
  event: SessionContext,
  input: {
    units: UnitDraft[];
    byId: ReadonlyMap<string, MastraDBMessage>;
    live: ReadonlyMap<string, LiveSource>;
    unobserved: () => MastraDBMessage[];
    survivors: Set<string>;
    record: ObservationTurn['record'];
    systemMessage: string[] | undefined;
    reminders: CachedReminders;
    reverted: boolean;
    stripGroups: boolean;
  },
): { messages: SessionRequestMessage[]; system: string[] } {
  const { units, byId, live, unobserved, record, systemMessage, reminders, reverted, stripGroups } = input;
  const survivors = new Set([...input.survivors, ...live.keys()]);
  for (const unit of units) {
    const copy = byId.get(unit.hostId);
    if (copy === undefined || isPluginCheckpoint(copy)) survivors.add(unit.hostId);
  }
  for (const id of coveredCheckpoints({ units, stored: byId, live, unobserved })) survivors.delete(id);
  const hasObservations = Boolean(record.activeObservations);
  const context = splitContext(systemMessage, hasObservations, stripGroups);
  const continuation = hasObservations ? continuationMessage(context.volatile, reverted) : undefined;
  const messages = applyResult(event.messages, {
    units,
    survivingIds: survivors,
    ...(continuation === undefined ? {} : { continuation }),
  });
  return {
    messages: withReminders(messages, event.messages, reminders.firstIndex, reminders.reminders, survivors),
    system: context.system,
  };
}

// A reflection newer than the revert rewrote the observations, so the note no longer applies.
function revertNote(memo: TurnMemo, record: ObservationTurn['record']): boolean {
  if (memo.revertedAt === undefined) return false;
  const rewritten = record.originType === 'reflection' && new Date(record.createdAt).getTime() > memo.revertedAt;
  return !rewritten;
}

function cachedReminders(
  memo: TurnMemo,
  print: string,
  units: UnitDraft[],
  byId: ReadonlyMap<string, MastraDBMessage>,
): CachedReminders {
  if (memo.gaps?.fingerprint !== print)
    memo.gaps = { fingerprint: print, cached: gapReminders(units, byId, memo.timeZone) };
  return memo.gaps.cached;
}

/**
 * Emits the engine's progress part, then saves the pending token count, as the processor does.
 * Call it under the session mutex, after `prepare()` or a direct engine call: the status store
 * closes any open observing or reflecting phase when the part arrives.
 */
export async function reportProgress(
  runtime: Runtime,
  om: ObservationalMemory,
  sessionID: string,
  record: ObservationTurn['record'],
  status: Pick<EngineStatus, 'pendingTokens' | 'threshold' | 'effectiveObservationTokensThreshold'>,
  stepNumber = 0,
): Promise<void> {
  const resourceId = resourceIdOf(sessionID);
  await om.emitProgress({
    record,
    stepNumber,
    pendingTokens: status.pendingTokens,
    threshold: status.threshold,
    effectiveObservationTokensThreshold: status.effectiveObservationTokensThreshold,
    currentObservationTokens: record.observationTokenCount ?? 0,
    writer: runtime.status.writer(sessionID),
    threadId: sessionID,
    resourceId,
  });
  await om
    .setPendingMessageTokens({
      recordId: record.id,
      threadId: sessionID,
      resourceId,
      pendingTokens: status.pendingTokens,
    })
    .catch((error: unknown) => warn(`Saving the pending token count of session ${sessionID} failed`, error));
}

function settlePause(runtime: Runtime, sessionID: string, memo: TurnMemo, failure: ModelFailure | undefined): void {
  const now = Date.now();
  if (failure !== undefined) {
    memo.pausedUntil = now + PAUSE_MS;
    runtime.status.set(sessionID, {
      lastError: { message: pauseMessage(memo.pausedUntil, failure, memo.timeZone), at: now },
    });
    return;
  }
  if (memo.pausedUntil !== undefined && now >= memo.pausedUntil) {
    delete memo.pausedUntil;
    runtime.status.set(sessionID, { lastError: undefined });
  }
}

function limits(runtime: Runtime): Map<string, ModelLimit | undefined> {
  return runtime.shared('mastra-om.turn.limits', () => new Map<string, ModelLimit | undefined>());
}

// A failed lookup applies no guard and is retried next call.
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

function reportDisabled(runtime: Runtime, sessionID: string): void {
  if (runtime.status.get(sessionID).reason !== 'disabled') {
    runtime.status.set(sessionID, { managed: false, reason: 'disabled' });
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
