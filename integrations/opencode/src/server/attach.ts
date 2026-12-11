import type { Plugin } from '@opencode/plugin';
import { parentOf } from '../host/context-request.js';
import type { HostModel } from '../host/context-request.js';
import { sessionModel, sessionRows } from '../host/history.js';
import type { SessionRow } from '../host/history.js';
import type { MastraDBMessage, ObservationalMemory, Runtime, SessionState, Thresholds } from './contracts.js';
import { ensureThresholds, isAbort, mirrorRows, reportStatus } from './history.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { pinTimeZone } from './temporal.js';
import { isPluginCheckpoint, unobservedTail } from './turn-engine.js';
import { failureWatch } from './turn-pause.js';
import { readFlags, turnMemo, writeFlags } from './turn-state.js';
import type { ActorModel } from './turn-state.js';

/**
 * Passes over the history before attaching gives up on catching up with a session that keeps
 * growing; whatever is left is observed by the turn driver once the session is managed.
 */
const MAX_PASSES = 3;

/** Refusals, each the whole message the RPC handler turns into the typed `unavailable` error. */
export const REFUSALS = {
  disabled: 'unavailable: Memory is off. The plugin options set enabled to false.',
  noWindow: 'unavailable: No OpenCode window has this session open. Open it and try again.',
  subagent: 'unavailable: Subagent sessions have no memory.',
  managed: 'unavailable: Memory already manages this session.',
  unseen: 'unavailable: Memory has not seen this session yet. Send a message, then attach.',
  running: 'unavailable: Attaching is already running for this session.',
  tooSmall: "unavailable: This model's context window is too small for memory. Switch to a model with a larger window.",
} as const;

/** Sessions with an attach running, shared by every location. */
function running(runtime: Runtime): Set<string> {
  return runtime.shared('mastra-om.attach.running', () => new Set<string>());
}

/**
 * Observes a backlog session's history in batches of about one observation threshold, then marks
 * the session managed. The runtime's `attach`.
 *
 * Every row `ctx.session.context` returns is mirrored with its own creation time, then the units
 * the record does not cover are observed batch by batch with `observe({ force: true })`. Each
 * batch takes the session mutex and releases it afterwards, so the session stays usable; the
 * prompt is left untouched until the session is managed. Progress is `onProgress(done, total)` in
 * batches, reported once before the first batch.
 *
 * Rejects with `unavailable: <reason>` before any work when attaching makes no sense. A failure
 * part-way keeps what was observed; attaching again continues from the record's cursor. An
 * interrupt or a clear of the session stops it quietly.
 */
export async function attachBacklog(
  runtime: Runtime,
  sessionID: string,
  onProgress: (done: number, total: number) => void,
): Promise<void> {
  const ctx = await claimAttach(runtime, sessionID);
  try {
    const state = runtime.session(sessionID);
    const model = sessionModel(await ctx.session.get({ sessionID }));
    const thresholds = await ensureThresholds(runtime, ctx, sessionID, model);
    if (thresholds === undefined) throw new Error(REFUSALS.tooSmall);
    const stopped = await observeBacklog({ runtime, ctx, sessionID, state, model, thresholds, onProgress });
    if (!stopped) await markManaged(runtime, ctx, sessionID, state);
  } finally {
    running(runtime).delete(sessionID);
  }
}

/**
 * Claims the session for attaching and returns the context of the location serving it. Rejects
 * with the reason attaching makes no sense: memory off, no location, a subagent session, a session
 * already managed, one the turn driver has not marked as a backlog, or an attach already running.
 * The caller releases the claim.
 */
async function claimAttach(runtime: Runtime, sessionID: string): Promise<Plugin.Context> {
  if (!runtime.options.enabled) throw new Error(REFUSALS.disabled);
  const ctx = runtime.ctxFor(sessionID);
  if (ctx === undefined) throw new Error(REFUSALS.noWindow);
  if ((await parentOf(ctx, sessionID)) !== undefined) throw new Error(REFUSALS.subagent);
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  const flags = await readFlags(ctx.storage, sessionID);
  if (memo.decided ? state.managed.value : flags?.managed === true) throw new Error(REFUSALS.managed);
  // The turn driver decides on its first call whether a session is a backlog.
  if ((memo.decided ? state.managed.reason : flags?.reason) !== 'backlog') throw new Error(REFUSALS.unseen);
  // Checked and claimed in one step, so two attaches started together cannot both pass.
  if (running(runtime).has(sessionID)) throw new Error(REFUSALS.running);
  running(runtime).add(sessionID);
  return ctx;
}

/**
 * Mirrors and observes the backlog pass by pass. A later pass runs only while the session grew by
 * more than one batch since the previous one. Returns true when the session was interrupted or
 * cleared.
 */
async function observeBacklog(input: {
  runtime: Runtime;
  ctx: Plugin.Context;
  sessionID: string;
  state: SessionState;
  model: HostModel | undefined;
  thresholds: Thresholds;
  onProgress: (done: number, total: number) => void;
}): Promise<boolean> {
  const { runtime, ctx, sessionID, state, thresholds, onProgress } = input;
  let done = 0;
  let total = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const plan = await state.mutex.run(async () => {
      const rows = await sessionRows(ctx, sessionID);
      await mirrorRows(runtime, sessionID, rows);
      const om = runtime.engine(sessionID);
      return { om, model: actorModel(input.model, rows), batches: await planBatches(om, sessionID, thresholds.messageTokens) };
    });
    if (pass > 0 && plan.batches.length <= 1) break;
    total += plan.batches.length;
    if (pass === 0 || plan.batches.length > 0) onProgress(done, total);
    for (const batch of plan.batches) {
      if (await state.mutex.run(() => observeBatch(runtime, sessionID, plan.om, plan.model, batch))) return true;
      done += 1;
      onProgress(done, total);
    }
    if (plan.batches.length === 0) break;
  }
  return false;
}

/** The model the Observer is told the session uses: the session's, else the newest reply's. */
function actorModel(model: HostModel | undefined, rows: SessionRow[]): ActorModel | undefined {
  if (model !== undefined) return { provider: model.providerID, modelId: model.id };
  const reply = rows.findLast((row) => row.type === 'assistant');
  return reply?.type === 'assistant' ? { provider: reply.model.providerID, modelId: reply.model.id } : undefined;
}

/**
 * Marks the session managed in its stored flags and state. The new `managed` object makes the turn
 * driver treat its memo as stale and decide again from the flags.
 */
async function markManaged(runtime: Runtime, ctx: Plugin.Context, sessionID: string, state: SessionState): Promise<void> {
  await state.mutex.run(async () => {
    const stored = await readFlags(ctx.storage, sessionID);
    const timeZone = stored?.timeZone ?? pinTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    await writeFlags(ctx.storage, sessionID, { managed: true, timeZone });
    state.managed = { value: true };
    runtime.status.set(sessionID, { managed: true, reason: undefined });
  });
}

/**
 * The units the record does not cover, oldest first, cut into batches of at most `messageTokens`
 * tokens. A unit larger than that is a batch on its own. Plugin checkpoints are never observed.
 */
async function planBatches(om: ObservationalMemory, sessionID: string, messageTokens: number): Promise<MastraDBMessage[][]> {
  const record = await om.getOrCreateRecord(sessionID, resourceIdOf(sessionID));
  const tail = await unobservedTail(om, sessionID, record.lastObservedAt, new Set());
  const unobserved = om.getUnobservedMessages(
    tail.filter((message) => !isPluginCheckpoint(message)),
    record,
  );
  const counter = om.getTokenCounter();
  const batches: MastraDBMessage[][] = [];
  let current: MastraDBMessage[] = [];
  let tokens = 0;
  for (const message of unobserved) {
    const size = counter.countMessage(message);
    if (current.length > 0 && tokens + size > messageTokens) {
      batches.push(current);
      current = [];
      tokens = 0;
    }
    current.push(message);
    tokens += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Observes one batch under the session mutex. Returns true when the session was interrupted or
 * cleared, which stops attaching; throws when the Observer failed, keeping earlier batches.
 */
async function observeBatch(
  runtime: Runtime,
  sessionID: string,
  om: ObservationalMemory,
  model: ActorModel | undefined,
  batch: MastraDBMessage[],
): Promise<boolean> {
  // Read inside the mutex: an interrupt or a clear replaces the controller.
  const signal = runtime.session(sessionID).abort.signal;
  if (signal.aborted) return true;
  const watch = failureWatch(runtime.status, sessionID);
  watch.capturing = true;
  /** Observes the batch and reports the pending tokens left after it. */
  const run = async () => {
    const result = await om.observe({
      abortSignal: signal,
      threadId: sessionID,
      resourceId: resourceIdOf(sessionID),
      messages: batch,
      force: true,
      requestContext: requestContextFor(sessionID),
      ...(model === undefined ? {} : { currentModel: model }),
      writer: watch.writer,
    });
    const rest = await unobservedTail(om, sessionID, result.record.lastObservedAt, new Set());
    await reportStatus(
      runtime,
      om,
      sessionID,
      rest.filter((message) => !isPluginCheckpoint(message)),
    );
    return result;
  };
  try {
    const result = model === undefined ? await run() : await om.getTokenCounter().runWithModelContext(model, run);
    if (watch.failure !== undefined) {
      throw new Error(`The ${watch.failure.role === 'observer' ? 'Observer' : 'Reflector'} model failed: ${watch.failure.error}`);
    }
    if (!result.observed && om.getUnobservedMessages(batch, result.record).length > 0) {
      throw new Error('The Observer returned no observations for part of the history. Run attach again to continue.');
    }
    return false;
  } catch (error) {
    if (isAbort(error, signal)) return true;
    throw error;
  } finally {
    watch.capturing = false;
  }
}
