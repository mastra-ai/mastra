import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { Thresholds } from '../config.js';
import * as texts from '../texts.js';
import { mirrorRows, reportStatus, sessionModel, sessionRows } from './history.js';
import type { SessionRow } from './history.js';
import { isAbort } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import type { HostModel, Project } from './project.js';
import type { Runtime, SessionState } from './runtime.js';
import { pinTimeZone } from './temporal.js';
import { failureWatch, isPluginCheckpoint, parentOf, unobservedTail } from './turn-engine.js';
import { loadConfig, recordConfig, turnMemo } from './turn-state.js';
import type { ActorModel } from './turn-state.js';

/** After this many passes over a growing session, the turn driver observes the rest. */
const MAX_PASSES = 3;

/** `unavailable:` marks a refusal for the RPC handler. */
export function refusal(key: keyof typeof texts.ATTACH_REFUSALS): string {
  return `unavailable: ${texts.ATTACH_REFUSALS[key]}`;
}

function running(runtime: Runtime): Set<string> {
  return runtime.shared('mastra-om.attach.running', () => new Set<string>());
}

/** Whether an attach is running for the session, for texts that should say memory is still reading it. */
export function isAttaching(runtime: Runtime, sessionID: string): boolean {
  return running(runtime).has(sessionID);
}

// Observes the history in threshold-sized batches, the mutex per batch, then marks the session
// managed. Refuses with `unavailable: <reason>` before any work; an interrupt or a clear stops it.
export async function attachBacklog(
  runtime: Runtime,
  sessionID: string,
  onProgress: (done: number, total: number) => void,
): Promise<void> {
  const { owner, thresholds, signal } = await claimAttach(runtime, sessionID);
  const { ctx } = owner;
  try {
    const state = runtime.session(sessionID);
    const model = sessionModel(await ctx.session.get({ sessionID }));
    const stopped = await observeBacklog({ runtime, ctx, sessionID, state, signal, model, thresholds, onProgress });
    if (!stopped) await markManaged(runtime, ctx, sessionID, state, signal);
  } finally {
    running(runtime).delete(sessionID);
  }
}

// The session's own project and the thresholds its hook stored: attach runs outside a hook, so it
// computes nothing and never takes another project's options.
async function claimAttach(
  runtime: Runtime,
  sessionID: string,
): Promise<{ owner: Project; thresholds: Thresholds; signal: AbortSignal }> {
  // Any load reads host sessions and storage, which are one namespace per server.
  const any = runtime.projectFor(sessionID);
  if (any === undefined) throw new Error(refusal('noWindow'));
  if ((await parentOf(any.ctx, sessionID)) !== undefined) throw new Error(refusal('subagent'));
  const config = await loadConfig(runtime, any.ctx.storage, sessionID);
  if (config.project === undefined) throw new Error(refusal('unseen'));
  const owner = runtime.projectFor(sessionID);
  if (owner?.key !== config.project) throw new Error(refusal('noWindow'));
  if (!owner.options.enabled) throw new Error(refusal('disabled'));
  if (config.tooSmall) throw new Error(refusal('tooSmall'));
  const { thresholds } = config;
  if (thresholds === undefined) throw new Error(refusal('unseen'));
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  if (memo.decided ? state.managed.value : config.managed === true) throw new Error(refusal('managed'));
  const reason = memo.decided ? state.managed.reason : config.reason;
  if (reason !== 'backlog' && reason !== 'detached') throw new Error(refusal('unseen'));
  // Checked and claimed in one step, so two attaches started together cannot both pass.
  if (running(runtime).has(sessionID)) throw new Error(refusal('running'));
  running(runtime).add(sessionID);
  // Read with the claim: an interrupt or a clear aborts this controller and installs a new one, and
  // one may run before the caller resumes.
  return { owner, thresholds, signal: state.abort.signal };
}

// Returns true when the session was interrupted or cleared.
async function observeBacklog(input: {
  runtime: Runtime;
  ctx: Plugin.Context;
  sessionID: string;
  state: SessionState;
  signal: AbortSignal;
  model: HostModel | undefined;
  thresholds: Thresholds;
  onProgress: (done: number, total: number) => void;
}): Promise<boolean> {
  const { runtime, ctx, sessionID, state, signal, thresholds, onProgress } = input;
  let done = 0;
  let total = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const plan = await state.mutex.run(async () => {
      if (signal.aborted) return undefined;
      const rows = await sessionRows(ctx, sessionID);
      await mirrorRows(runtime, sessionID, rows);
      const om = runtime.engine(sessionID);
      return {
        om,
        model: actorModel(input.model, rows),
        batches: await planBatches(om, sessionID, thresholds.messageTokens),
      };
    });
    if (plan === undefined) return true;
    if (pass > 0 && plan.batches.length <= 1) break;
    total += plan.batches.length;
    if (pass === 0 || plan.batches.length > 0) onProgress(done, total);
    for (const batch of plan.batches) {
      if (await state.mutex.run(() => observeBatch(runtime, sessionID, signal, plan.om, plan.model, batch))) {
        return true;
      }
      done += 1;
      onProgress(done, total);
    }
    if (plan.batches.length === 0) break;
  }
  return false;
}

function actorModel(model: HostModel | undefined, rows: SessionRow[]): ActorModel | undefined {
  if (model !== undefined) return { provider: model.providerID, modelId: model.id };
  const reply = rows.findLast(row => row.type === 'assistant');
  return reply?.type === 'assistant' ? { provider: reply.model.providerID, modelId: reply.model.id } : undefined;
}

// A new `managed` object makes the driver treat its memo as stale and decide again from the flags.
async function markManaged(
  runtime: Runtime,
  ctx: Plugin.Context,
  sessionID: string,
  state: SessionState,
  signal: AbortSignal,
): Promise<void> {
  await state.mutex.run(async () => {
    if (signal.aborted) return;
    const stored = await loadConfig(runtime, ctx.storage, sessionID);
    const timeZone = stored.timeZone ?? pinTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
    await recordConfig(runtime, ctx.storage, sessionID, { managed: true, reason: undefined, timeZone });
    state.managed = { value: true };
  });
}

async function planBatches(
  om: ObservationalMemory,
  sessionID: string,
  messageTokens: number,
): Promise<MastraDBMessage[][]> {
  const record = await om.getOrCreateRecord(sessionID, resourceIdOf(sessionID));
  const tail = await unobservedTail(om, sessionID, record.lastObservedAt, new Set());
  const unobserved = om.getUnobservedMessages(
    tail.filter(message => !isPluginCheckpoint(message)),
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

// Returns true when the session was interrupted or cleared; throws when the Observer failed.
async function observeBatch(
  runtime: Runtime,
  sessionID: string,
  signal: AbortSignal,
  om: ObservationalMemory,
  model: ActorModel | undefined,
  batch: MastraDBMessage[],
): Promise<boolean> {
  if (signal.aborted) return true;
  const watch = failureWatch(runtime.status, sessionID);
  watch.capturing = true;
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
      rest.filter(message => !isPluginCheckpoint(message)),
    );
    return result;
  };
  try {
    const result = model === undefined ? await run() : await om.getTokenCounter().runWithModelContext(model, run);
    if (watch.failure !== undefined) {
      throw new Error(texts.attachModelFailed(watch.failure.role, watch.failure.error));
    }
    if (!result.observed && om.getUnobservedMessages(batch, result.record).length > 0) {
      throw new Error(texts.ATTACH_INCOMPLETE);
    }
    return false;
  } catch (error) {
    if (isAbort(error, signal)) return true;
    throw error;
  } finally {
    watch.capturing = false;
  }
}
