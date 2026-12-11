import { parentOf } from '../host/context-request.js';
import { sessionRows } from '../host/history.js';
import type { MastraDBMessage, ObservationalMemory, Runtime } from './contracts.js';
import { ensureThresholds, isAbort, mirrorRows, reportProgress } from './history.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { pinTimeZone } from './temporal.js';
import { unobservedTail } from './turn-engine.js';
import { failureWatch } from './turn-pause.js';
import { readFlags, turnMemo, writeFlags } from './turn-state.js';
import type { ActorModel } from './turn-state.js';

/**
 * Passes over the history before attaching gives up on catching up with a session that keeps
 * growing; whatever is left is observed by the turn driver once the session is managed.
 */
const MAX_PASSES = 3;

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
  if (!runtime.options.enabled) throw new Error('unavailable: memory is turned off in the plugin options');
  const ctx = runtime.ctxFor(sessionID);
  if (ctx === undefined) throw new Error('unavailable: no OpenCode location serves this session');
  if ((await parentOf(ctx, sessionID)) !== undefined) throw new Error('unavailable: subagent sessions get no memory');
  const state = runtime.session(sessionID);
  const memo = turnMemo(runtime, sessionID, state);
  const flags = await readFlags(ctx.storage, sessionID);
  const managed = memo.decided ? state.managed.value : flags?.managed === true;
  const reason = memo.decided ? state.managed.reason : flags?.reason;
  if (managed) throw new Error('unavailable: memory already manages this session');
  // The turn driver decides on its first call whether a session is a backlog.
  if (reason !== 'backlog') {
    throw new Error('unavailable: memory has not seen this session yet; send a message first');
  }
  if (running(runtime).has(sessionID)) throw new Error('unavailable: attaching is already running for this session');
  running(runtime).add(sessionID);
  try {
    const session = await ctx.session.get({ sessionID });
    // The host's model ref types are branded; the guard only reads the two ids.
    const sessionModel = session.model as Parameters<typeof ensureThresholds>[3];
    await ensureThresholds(runtime, ctx, sessionID, sessionModel);
    const messageTokens = state.thresholds!.messageTokens;

    let done = 0;
    let total = 0;
    let reported = false;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const plan = await state.mutex.run(async () => {
        const rows = await sessionRows(ctx, sessionID);
        await mirrorRows(runtime, sessionID, rows);
        const om = runtime.engine(sessionID);
        const assistant = rows.findLast((row) => row.type === 'assistant');
        const model: ActorModel | undefined =
          sessionModel !== undefined
            ? { provider: sessionModel.providerID, modelId: sessionModel.id }
            : assistant?.type === 'assistant'
              ? { provider: assistant.model.providerID, modelId: assistant.model.id }
              : undefined;
        return { om, model, batches: await planBatches(om, sessionID, messageTokens) };
      });
      // A later pass only runs while the history grew by at least a whole threshold.
      if (pass > 0 && plan.batches.length <= 1) break;
      total += plan.batches.length;
      if (!reported || plan.batches.length > 0) onProgress(done, total);
      reported = true;
      for (const batch of plan.batches) {
        const stopped = await state.mutex.run(() => observeBatch(runtime, sessionID, plan.om, plan.model, batch));
        if (stopped) return;
        done += 1;
        onProgress(done, total);
      }
      if (plan.batches.length === 0) break;
    }

    await state.mutex.run(async () => {
      const stored = await readFlags(ctx.storage, sessionID);
      const timeZone = stored?.timeZone ?? pinTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
      await writeFlags(ctx.storage, sessionID, { managed: true, timeZone });
      // A new object: the turn driver treats its memo as stale and decides again from the flags.
      state.managed = { value: true };
      runtime.status.set(sessionID, { managed: true, reason: undefined });
    });
  } finally {
    running(runtime).delete(sessionID);
  }
}

/**
 * The units the record does not cover, oldest first, cut into batches of at most `messageTokens`
 * tokens. A unit larger than that is a batch on its own.
 */
async function planBatches(om: ObservationalMemory, sessionID: string, messageTokens: number): Promise<MastraDBMessage[][]> {
  const record = await om.getOrCreateRecord(sessionID, resourceIdOf(sessionID));
  const { messages } = await om.getStorage().listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  const unobserved = om.getUnobservedMessages(messages, record);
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
    await reportProgress({ om, sessionID, writer: watch.writer, messages: rest, stepNumber: 0 });
    return result;
  };
  try {
    const result = model === undefined ? await run() : await om.getTokenCounter().runWithModelContext(model, run);
    if (watch.failure !== undefined) throw new Error(`The ${watch.failure.role === 'observer' ? 'Observer' : 'Reflector'} model failed: ${watch.failure.error}`);
    if (!result.observed && om.getUnobservedMessages(batch, result.record).length > 0) {
      throw new Error('The Observer returned no observations');
    }
    return false;
  } catch (error) {
    if (isAbort(error, signal)) return true;
    throw error;
  } finally {
    watch.capturing = false;
  }
}
