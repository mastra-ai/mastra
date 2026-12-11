import type { MessageList } from '@mastra/core/agent';
import type { Plugin } from '@opencode/plugin';
import { isPrecompute, sessionRows } from '../host/history.js';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import type { CompactionEvent } from '../host/session-hooks.js';
import type { MastraDBMessage, ObservationalMemory, Register, Runtime, SessionState, UnitDraft } from './contracts.js';
import { ensureThresholds, isAbort, isManaged, messageOf, reportStatus } from './history.js';
import { warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { buildMessageList, emptyList, turnOpener, unobservedTail } from './turn-engine.js';
import { failureWatch, PAUSE_MS, pauseMessage } from './turn-pause.js';
import { turnMemo } from './turn-state.js';
import type { ActorModel, TurnMemo } from './turn-state.js';
import { toUnits } from './units.js';

/** The summary sentence when OpenCode keeps the newest messages beside it. */
export const SUMMARY_KEPT =
  'Earlier messages of this conversation are summarized in the <observations> block of the system prompt; the newest messages are kept below.';

/** The summary sentence when nothing is kept beside it. */
export const SUMMARY_ALONE =
  'Earlier messages of this conversation are summarized in the <observations> block of the system prompt.';

/** The line before the request carried in the summary. */
export const REQUEST_LINE = 'The request in progress when this summary was written:';

/** Ends a carried request that was cut to fit the budget. */
export const REQUEST_CUT = '[request truncated]';

/**
 * Tokens of the newest units OpenCode keeps as text beside the summary. Everything before them is
 * observed by the catch-up, so the kept text only has to give the model the last few messages
 * verbatim; the request that opened the turn is carried separately. A quarter of OpenCode's own
 * kept range (15,000 tokens, src/host/history.ts) keeps an overflow retry, which sees only the
 * checkpoint, far below any window the context-window guard accepts.
 */
export const KEEP_TOKENS = 4_000;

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
 * The `compaction` hook body. Leaves the event alone for an unmanaged session, a window too small
 * for memory, a background precompute, an interrupt, and a failed catch-up, so OpenCode compacts
 * the way it would without the plugin. Never throws.
 *
 * A precompute (src/host/history.ts) only mirrors the rows it shows: it may run while the user's
 * step waits, its result may never be used, and its cursor could not cover the rows after its
 * cut. OpenCode then writes its own checkpoint, which the driver treats as an ordinary unit, and
 * the rows stay reachable through the mirror.
 */
export async function onCompaction(ctx: Plugin.Context, runtime: Runtime, event: CompactionEvent): Promise<void> {
  const { sessionID } = event;
  try {
    if (!(await isManaged(runtime, ctx, sessionID))) return;
    const state = runtime.session(sessionID);
    state.ctx = ctx;
    // The model list lookup runs before the mutex, so a waiting step is not held up by it.
    if ((await ensureThresholds(runtime, ctx, sessionID, event.model)) === undefined) return;
    const memo = turnMemo(runtime, sessionID, state);
    const units = toUnits(event.messages).units;
    // The producing model of a row first seen here: see src/host/context-request.ts.
    const producer = memo.previousModel ?? { provider: event.model.providerID, modelId: event.model.id };
    for (const unit of units) if (unit.role === 'assistant') unit.model = producer;

    if (isPrecompute(units.map((unit) => unit.hostId), await sessionRows(ctx, sessionID))) {
      await state.mutex.run(() => runtime.mirror.sync(sessionID, units));
      return;
    }
    const result = await state.mutex.run(() => catchUp(runtime, event, state, memo, units));
    if (result !== undefined) event.result = result;
  } catch (error) {
    warn(`Supplying the compaction for session ${sessionID} failed; OpenCode summarizes on its own`, error);
  }
}

/** The engine pieces one catch-up works with. */
interface CatchUp {
  om: ObservationalMemory;
  sessionID: string;
  signal: AbortSignal;
  model: ActorModel;
  writer: ReturnType<typeof failureWatch>['writer'];
}

/**
 * Mirrors the rows the hook shows, activates buffered chunks and observes everything before the
 * kept range, then builds the result. Undefined when OpenCode should summarise.
 *
 * The kept range stays unobserved: OpenCode shows it as text in the checkpoint, and the turn
 * driver keeps a plugin checkpoint in the request while a unit older than it is unobserved, so the
 * kept units reach the model once, as text, until the engine observes them.
 */
async function catchUp(
  runtime: Runtime,
  event: CompactionEvent,
  state: SessionState,
  memo: TurnMemo,
  units: UnitDraft[],
): Promise<CompactionEvent['result']> {
  const { sessionID } = event;
  // Read inside the mutex: an interrupt or a clear replaces the controller.
  const signal = state.abort.signal;
  const om = runtime.engine(sessionID);
  const model = { provider: event.model.providerID, modelId: event.model.id };
  const { stored } = await runtime.mirror.sync(sessionID, units);
  const byId = new Map(stored.map((message) => [message.id, message]));
  const watch = failureWatch(runtime.status, sessionID);
  const step: CatchUp = { om, sessionID, signal, model, writer: watch.writer };
  try {
    const outcome = await om.getTokenCounter().runWithModelContext(model, async () => {
      let record = await om.getOrCreateRecord(sessionID, resourceIdOf(sessionID));
      const tail = await unobservedTail(om, sessionID, record.lastObservedAt, new Set(byId.keys()));
      const copies = [...stored, ...tail];
      record = await activate(step, listOf(om, sessionID, copies, record));
      const unobserved = new Set(om.getUnobservedMessages(stored, record).map((message) => message.id));
      const range = keptRange(om, units, byId, unobserved);
      const kept = range.observe ? new Set<string>() : new Set(units.slice(range.start).map((unit) => unit.hostId));
      const before = listOf(
        om,
        sessionID,
        copies.filter((message) => !kept.has(message.id)),
        record,
      );
      const result = await observeBefore(step, before, memo, watch);
      await reportStatus(runtime, om, sessionID, listOf(om, sessionID, copies, result.record).get.all.db(), state.step);
      return { ...result, keep: range.start };
    });
    // An interrupt during the catch-up cancels the compaction's own work as well.
    if (signal.aborted) return undefined;
    if (outcome.status === 'failed') {
      reportFailure(runtime, sessionID, memo, watch.failure);
      return undefined;
    }
    if (outcome.status === 'paused' || !outcome.record.activeObservations || !outcome.record.lastObservedAt) {
      return undefined;
    }
    return compactionResult(units, outcome.keep, new Date(outcome.record.lastObservedAt).getTime(), (request) =>
      fitRequest(om, request),
    );
  } catch (error) {
    if (isAbort(error, signal)) return undefined;
    warn(`Catching up memory for session ${sessionID} before compaction failed`, error);
    runtime.status.set(sessionID, { lastError: { message: `${FALLBACK} ${messageOf(error)}`, at: Date.now() } });
    return undefined;
  }
}

/** A message list of what the record leaves unobserved among `copies`. */
function listOf(
  om: ObservationalMemory,
  sessionID: string,
  copies: MastraDBMessage[],
  record: Awaited<ReturnType<ObservationalMemory['getOrCreateRecord']>>,
): MessageList {
  return buildMessageList({ om, list: emptyList(sessionID), copies, live: new Map(), record });
}

/**
 * Waits for buffering and activates every buffered chunk, as a step does at the start of a turn,
 * resetting the buffer boundary afterwards. Returns the record after activation.
 */
async function activate(step: CatchUp, list: MessageList) {
  const { om, sessionID, signal, model, writer } = step;
  const resourceId = resourceIdOf(sessionID);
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
  if (!activation.activated) return activation.record;
  // Without the reset the in-memory buffer boundary keeps its old value and holds back buffering.
  await om.resetBufferingState({
    threadId: sessionID,
    resourceId,
    recordId: activation.record.id,
    activatedMessageIds: activation.activatedMessageIds,
    abortSignal: signal,
  });
  return activation.record;
}

/**
 * Observes the units before the kept range with one forced Observer call. Nothing to observe
 * means no call. While the session is paused after a model failure it makes no call either.
 */
async function observeBefore(
  step: CatchUp,
  list: MessageList,
  memo: TurnMemo,
  watch: ReturnType<typeof failureWatch>,
): Promise<{ status: 'observed' | 'paused' | 'failed'; record: Awaited<ReturnType<ObservationalMemory['getOrCreateRecord']>> }> {
  const { om, sessionID, signal, model } = step;
  const resourceId = resourceIdOf(sessionID);
  const messages = list.get.all.db();
  if (messages.length === 0) return { status: 'observed', record: await om.getOrCreateRecord(sessionID, resourceId) };
  if (memo.pausedUntil !== undefined && Date.now() < memo.pausedUntil) {
    return { status: 'paused', record: await om.getOrCreateRecord(sessionID, resourceId) };
  }
  watch.capturing = true;
  try {
    const result = await om.observe({
      abortSignal: signal,
      threadId: sessionID,
      resourceId,
      messages,
      messageList: list,
      force: true,
      requestContext: requestContextFor(sessionID),
      currentModel: model,
      writer: step.writer,
    });
    const failed = !result.observed || watch.failure !== undefined;
    return { status: failed ? 'failed' : 'observed', record: result.record };
  } finally {
    watch.capturing = false;
  }
}

/**
 * Reports a catch-up that could not observe. A final model failure starts the same pause the turn
 * driver starts; the engine's failure part already gave the status store an entry naming the
 * model's role, so no entry is added here. Any other failure only sets `lastError`.
 */
function reportFailure(
  runtime: Runtime,
  sessionID: string,
  memo: TurnMemo,
  failure: ReturnType<typeof failureWatch>['failure'],
): void {
  const now = Date.now();
  if (failure === undefined) {
    runtime.status.set(sessionID, { lastError: { message: FALLBACK, at: now } });
    return;
  }
  memo.pausedUntil = now + PAUSE_MS;
  runtime.status.set(sessionID, { lastError: { message: pauseMessage(memo.pausedUntil, failure, memo.timeZone), at: now } });
}

/** The units OpenCode keeps as text, and whether the catch-up observes them as well. */
export interface KeptRange {
  /** Index of the first kept unit; `units.length` when nothing is kept. */
  start: number;
  /**
   * True when only the newest unit is kept and it is observed too: it is already covered, or it
   * alone is larger than {@link KEEP_TOKENS}. OpenCode cuts each tool
   * output in the checkpoint text to 1,250 characters (src/host/history.ts), after any
   * compaction, the plugin's or its own, so such a unit is observed now and its observation
   * carries the details; it is still kept so its text stays visible for the next step.
   */
  observe: boolean;
}

/**
 * The units OpenCode keeps as text: the oldest unit such that the units from it on fit
 * {@link KEEP_TOKENS}, counted on their stored copies with the engine's token counter. The range
 * never starts at or before a checkpoint, since a compaction row adds no recent text, nor at or
 * before a unit the record covers, which would reach the model both as observations and as text.
 * Chosen after activation, which can cover units.
 */
export function keptRange(
  om: Pick<ObservationalMemory, 'getTokenCounter'>,
  units: UnitDraft[],
  stored: ReadonlyMap<string, MastraDBMessage>,
  unobserved: ReadonlySet<string>,
): KeptRange {
  const counter = om.getTokenCounter();
  let start = units.length;
  let tokens = 0;
  while (start > 0) {
    const unit = units[start - 1]!;
    const copy = stored.get(unit.hostId);
    // A unit with no stored copy (persistence dropped it, as an image-only message can be) is not
    // covered by anything, so it counts as unobserved: before the range nothing would hold it.
    if (unit.origin === 'checkpoint' || (copy !== undefined && !unobserved.has(unit.hostId))) break;
    const size = copy === undefined ? 0 : counter.countMessage(copy);
    if (tokens + size > KEEP_TOKENS) {
      if (start < units.length) break;
      return { start: start - 1, observe: true };
    }
    tokens += size;
    start -= 1;
  }
  // The newest unit is already covered (activation took it): it stays visible as text for the next
  // step anyway, since a missing `keepID` would let OpenCode keep up to its own 15,000 tokens.
  const newest = units.at(-1);
  if (start === units.length && newest !== undefined && newest.origin !== 'checkpoint') {
    return { start: units.length - 1, observe: true };
  }
  return { start, observe: false };
}

/**
 * Cuts a carried request to {@link KEEP_TOKENS}, so a pasted wall of text cannot grow every later
 * summary. The cut is marked.
 */
export function fitRequest(om: Pick<ObservationalMemory, 'getTokenCounter'>, request: string): string {
  const counter = om.getTokenCounter();
  let tokens = counter.countString(request);
  if (tokens <= KEEP_TOKENS) return request;
  let text = request;
  while (tokens > KEEP_TOKENS) {
    text = text.slice(0, Math.floor((text.length * KEEP_TOKENS * 0.9) / tokens));
    tokens = counter.countString(text);
  }
  return `${text}\n${REQUEST_CUT}`;
}

/**
 * The result that replaces OpenCode's summary: the summary sentence, the cursor, the request in
 * progress and `keepID`.
 *
 * `keepID` is the first unit of the kept range (see {@link keptRange}). The request that opened
 * the turn, cut by `fit`, is stored in the plugin's metadata every time, so a later compaction
 * carries it from the previous checkpoint when no user unit is in view. It goes into the summary
 * text when it is not in the kept range, so the model still reads it on an overflow retry, which
 * sees only the checkpoint.
 */
export function compactionResult(
  units: UnitDraft[],
  keep: number,
  cursor: number,
  fit: (request: string) => string = (request) => request,
): NonNullable<CompactionEvent['result']> {
  const opener = turnOpener(units);
  const openerAt = opener === undefined ? -1 : units.indexOf(opener);
  const whole = opener?.origin === 'user' ? textOf(opener) : carriedRequest(opener);
  const request = whole === undefined ? undefined : fit(whole);
  const keepID = units[keep]?.hostId;
  const kept = request !== undefined && opener?.origin === 'user' && openerAt >= keep;
  const summary = [
    keepID === undefined ? SUMMARY_ALONE : SUMMARY_KEPT,
    ...(request !== undefined && !kept ? ['', REQUEST_LINE, request] : []),
  ].join('\n');
  return {
    summary,
    metadata: {
      [CHECKPOINT_METADATA_KEY]: { cursor, ...(request === undefined ? {} : { request }) },
      ...(keepID === undefined ? {} : { keepID }),
    },
  };
}

/** The request an earlier plugin checkpoint carried in its metadata, if any. */
function carriedRequest(checkpoint: UnitDraft | undefined): string | undefined {
  const own = checkpoint?.metadata?.[CHECKPOINT_METADATA_KEY];
  const request = typeof own === 'object' && own !== null ? (own as { request?: unknown }).request : undefined;
  return typeof request === 'string' && request !== '' ? request : undefined;
}

/** The text of a user unit's text parts. */
function textOf(unit: UnitDraft): string | undefined {
  const text = unit.parts
    .flatMap((part) => (part.type === 'text' ? [(part as { text: string }).text] : []))
    .join('\n');
  return text === '' ? undefined : text;
}
