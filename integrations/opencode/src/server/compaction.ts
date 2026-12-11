import type { Plugin } from '@opencode/plugin';
import { inFlightRecentText } from '../host/history.js';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import type { CompactionEvent } from '../host/session-hooks.js';
import type { Register, Runtime, SessionState, UnitDraft } from './contracts.js';
import { ensureThresholds, isAbort, isManaged, messageOf, reportProgress } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { buildMessageList, emptyList, turnOpener, unobservedTail } from './turn-engine.js';
import { failureWatch, PAUSE_MS, pauseMessage } from './turn-pause.js';
import { turnMemo } from './turn-state.js';
import type { TurnMemo } from './turn-state.js';
import { toUnits } from './units.js';

/** The summary OpenCode stores and shows inside the checkpoint. */
export const SUMMARY =
  'The earlier conversation is recorded in the observations in the system prompt; the most recent messages follow as text.';

/** What the status says when the catch-up failed and OpenCode summarises on its own. */
const FALLBACK = 'Memory could not catch up before compaction, so OpenCode summarized the conversation itself.';

/**
 * Registers the `compaction` hook. For a managed session it catches Observational Memory up and
 * supplies the compaction result, so OpenCode's summary call is replaced by observations.
 */
export const register: Register = async (ctx, runtime) => {
  const registration = await ctx.session.hook('compaction', (event) => onCompaction(ctx, runtime, event));
  return () => registration.dispose();
};

/**
 * The `compaction` hook body. Leaves the event alone for an unmanaged session, after an interrupt,
 * and when the catch-up fails, so OpenCode compacts the way it would without the plugin. Never
 * throws.
 */
export async function onCompaction(ctx: Plugin.Context, runtime: Runtime, event: CompactionEvent): Promise<void> {
  const { sessionID } = event;
  try {
    if (!(await isManaged(runtime, ctx, sessionID))) return;
    const state = runtime.session(sessionID);
    state.ctx = ctx;
    const result = await state.mutex.run(() => catchUp(ctx, runtime, event, state));
    if (result !== undefined) event.result = result;
  } catch (error) {
    warn(`Supplying the compaction for session ${sessionID} failed; OpenCode summarizes on its own`, error);
  }
}

/**
 * Mirrors the rows the hook shows, waits for buffering, activates buffered chunks and observes
 * whatever is still unobserved, then builds the result. Undefined when OpenCode should summarise.
 *
 * The hook carries no reason and also runs from OpenCode's background precompute
 * (src/host/history.ts), so every step is skipped when it has nothing to do: no chunk to activate
 * and nothing unobserved means no model call.
 */
async function catchUp(
  ctx: Plugin.Context,
  runtime: Runtime,
  event: CompactionEvent,
  state: SessionState,
): Promise<CompactionEvent['result']> {
  const { sessionID } = event;
  const resourceId = resourceIdOf(sessionID);
  // Read inside the mutex: an interrupt or a clear replaces the controller.
  const signal = state.abort.signal;
  const memo = turnMemo(runtime, sessionID, state);
  await ensureThresholds(runtime, ctx, sessionID, event.model);
  const om = runtime.engine(sessionID);
  const model = { provider: event.model.providerID, modelId: event.model.id };

  const { units } = toUnits(event.messages);
  // OpenCode writes one assistant row per model call, so a row first seen here came from the last
  // call's model; the mirror ignores this for rows it already stored.
  for (const unit of units) if (unit.role === 'assistant') unit.model = memo.previousModel ?? model;
  const { stored } = await runtime.mirror.sync(sessionID, units);

  const watch = failureWatch(runtime.status, sessionID);
  const writer = watch.writer;
  const requestContext = requestContextFor(sessionID);
  try {
    const outcome = await om.getTokenCounter().runWithModelContext(model, async () => {
      const before = await om.getOrCreateRecord(sessionID, resourceId);
      const tail = await unobservedTail(om, sessionID, before.lastObservedAt, new Set(stored.map((m) => m.id)));
      const list = buildMessageList(emptyList(sessionID), [...stored, ...tail], new Map());

      await om.waitForBuffering(sessionID, resourceId, 30_000, signal);
      const activation = await om.activate({
        abortSignal: signal,
        threadId: sessionID,
        resourceId,
        messages: list.get.all.db(),
        messageList: list,
        currentModel: model,
        writer,
      });
      if (activation.activated) {
        // As a step does after activating; without the reset the in-memory buffer boundary stays
        // at its old value and blocks the next buffering.
        list.removeByIds(activation.activatedMessageIds ?? [], { pruned: true });
        await om.resetBufferingState({
          threadId: sessionID,
          resourceId,
          recordId: activation.record.id,
          activatedMessageIds: activation.activatedMessageIds,
          abortSignal: signal,
        });
      }

      let failed = false;
      const pending = om.getUnobservedMessages(list.get.all.db(), await om.getOrCreateRecord(sessionID, resourceId));
      if (pending.length > 0) {
        if (memo.pausedUntil !== undefined && Date.now() < memo.pausedUntil) {
          failed = true;
        } else {
          watch.capturing = true;
          try {
            const observed = await om.observe({
              abortSignal: signal,
              threadId: sessionID,
              resourceId,
              messages: list.get.all.db(),
              messageList: list,
              force: true,
              requestContext,
              currentModel: model,
              writer,
            });
            failed = !observed.observed || watch.failure !== undefined;
          } finally {
            watch.capturing = false;
          }
        }
      }
      await reportProgress({ om, sessionID, writer, messages: list.get.all.db(), stepNumber: state.step });
      return { failed, record: await om.getOrCreateRecord(sessionID, resourceId) };
    });

    if (outcome.failed) {
      reportFailure(runtime, sessionID, memo, watch.failure);
      return undefined;
    }
    const cursor = outcome.record.lastObservedAt;
    // Without observations there is nothing for the summary to point at.
    if (cursor === undefined || !outcome.record.activeObservations) return undefined;
    return compactionResult(units, new Date(cursor).getTime());
  } catch (error) {
    if (isAbort(error, signal)) return undefined;
    warn(`Catching up memory for session ${sessionID} before compaction failed`, error);
    const at = Date.now();
    runtime.status.set(sessionID, { lastError: { message: `${FALLBACK} ${messageOf(error)}`, at } });
    runtime.status.activity(sessionID, { at, kind: 'failure', text: FALLBACK });
    return undefined;
  }
}

/**
 * Reports a catch-up that could not observe. A final model failure starts the same pause the turn
 * driver starts, so the next steps do not wait through another failing call; while a pause is
 * running its message stays in the status.
 */
function reportFailure(
  runtime: Runtime,
  sessionID: string,
  memo: TurnMemo,
  failure: ReturnType<typeof failureWatch>['failure'],
): void {
  const now = Date.now();
  if (failure !== undefined) {
    memo.pausedUntil = now + PAUSE_MS;
    runtime.status.set(sessionID, {
      lastError: { message: pauseMessage(memo.pausedUntil, failure, memo.timeZone), at: now },
    });
  } else if (memo.pausedUntil === undefined || now >= memo.pausedUntil) {
    runtime.status.set(sessionID, { lastError: { message: FALLBACK, at: now } });
  }
  runtime.status.activity(sessionID, { at: now, kind: 'failure', text: FALLBACK });
}

/**
 * The result that replaces OpenCode's summary: one line pointing at the observations, the cursor
 * the turn driver uses to drop the checkpoint once later observations cover it, and `keepID`.
 *
 * `keepID` is the unit that opened the user turn in flight. After a successful catch-up every unit
 * before it is observed, and from it on OpenCode keeps the rows as text in the checkpoint's recent
 * context (src/host/history.ts), so nothing unobserved leaves the model's view and the user's
 * request survives an overflow retry, which sees only the checkpoint. Keeping more would repeat
 * observed history; keeping less would hide the request until the checkpoint is dropped.
 *
 * When no user unit is in view, the request lives in the previous checkpoint's recent text, which
 * a new compaction drops. The summary then carries that text, and `keepID` is the first unit after
 * that checkpoint; with no such unit OpenCode picks the kept range itself.
 */
export function compactionResult(units: UnitDraft[], cursor: number): NonNullable<CompactionEvent['result']> {
  const opener = turnOpener(units);
  let summary = SUMMARY;
  let keepID: string | undefined;
  if (opener?.origin === 'user') {
    keepID = opener.hostId;
  } else {
    const carried = opener === undefined ? '' : inFlightRecentText(opener.metadata);
    if (carried) summary = `${SUMMARY}\n\nThe request in progress when this summary was written:\n${carried}`;
    const after = opener === undefined ? units[0] : units[units.indexOf(opener) + 1];
    keepID = after?.origin === 'checkpoint' ? undefined : after?.hostId;
  }
  return {
    summary,
    metadata: { [CHECKPOINT_METADATA_KEY]: { cursor }, ...(keepID === undefined ? {} : { keepID }) },
  };
}
