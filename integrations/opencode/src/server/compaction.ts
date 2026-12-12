import type { MastraDBMessage, MessageList } from '@mastra/core/agent';
import { optimizeObservationsForContext } from '@mastra/memory/processors';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionCompaction } from '@opencode/plugin/promise/session';
import { readableLines } from '../observation-text.js';
import * as texts from '../texts.js';
import { detaching, markDetached } from './detach.js';
import { isPrecompute, readObservations, reportStatus, sessionRows } from './history.js';
import { isAbort, messageOf, warn } from './log.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import type { Cleanup, Runtime, SessionState } from './runtime.js';
import { ensureThresholds } from './settings.js';
import {
  buildMessageList,
  emptyList,
  failureWatch,
  PAUSE_MS,
  pauseMessage,
  turnOpener,
  unobservedTail,
} from './turn-engine.js';
import { isManaged, turnMemo } from './turn-state.js';
import type { ActorModel, TurnMemo } from './turn-state.js';
import { CHECKPOINT_METADATA_KEY, toUnits } from './units.js';
import type { UnitDraft } from './units.js';

export const SUMMARY_KEPT =
  'Earlier messages of this conversation are summarized in the <observations> block of the system prompt; the newest messages are kept below.';

const SUMMARY_ALONE =
  'Earlier messages of this conversation are summarized in the <observations> block of the system prompt.';

/** Opens the summary of `/memory detach`, which OpenCode keeps and sends without the plugin. */
export const SUMMARY_DETACHED =
  'Earlier messages of this conversation were condensed into the observations below. They record what was asked, decided and done, with file paths, commands and results. The most recent messages may be repeated below.';

export const REQUEST_LINE = 'The request in progress when this summary was written:';

const REQUEST_CUT = '[request truncated]';

/**
 * Tokens of the newest units kept as text beside the summary. A quarter of OpenCode's own kept
 * range (15,000), so an overflow retry, which sees only the checkpoint, stays small.
 */
export const KEEP_TOKENS = 4_000;

export async function register(ctx: Plugin.Context, runtime: Runtime): Promise<Cleanup> {
  const registration = await ctx.session.hook('compaction', event => onCompaction(ctx, runtime, event));
  return () => registration.dispose();
}

/**
 * Leaves the event alone (OpenCode summarises) for an unmanaged session, a window too small for
 * memory, an interrupt or a failed catch-up. A background precompute only mirrors its rows: its
 * result may never be used and its cursor could not cover the rows after its cut. Never throws.
 */
async function onCompaction(ctx: Plugin.Context, runtime: Runtime, event: SessionCompaction): Promise<void> {
  const { sessionID } = event;
  try {
    if (!(await isManaged(runtime, ctx, sessionID))) return;
    const state = runtime.session(sessionID);
    state.ctx = ctx;
    // Before the mutex, so a waiting step is not held up by the model list lookup.
    if ((await ensureThresholds(runtime, ctx, sessionID, event.model)) === undefined) return;
    const memo = turnMemo(runtime, sessionID, state);
    const units = toUnits(event.messages).units;
    // A row first seen here came from the previous call's model.
    const producer = memo.previousModel ?? { provider: event.model.providerID, modelId: event.model.id };
    for (const unit of units) if (unit.role === 'assistant') unit.model = producer;

    if (
      isPrecompute(
        units.map(unit => unit.hostId),
        await sessionRows(ctx, sessionID),
      )
    ) {
      await state.mutex.run(() => runtime.mirror.sync(sessionID, units));
      return;
    }
    const detach = detaching(runtime).has(sessionID);
    const result = await state.mutex.run(async () => {
      const supplied = await catchUp(runtime, event, state, memo, units, detach);
      // Known limit: written before OpenCode stores the summary, so a crash in between leaves the old checkpoint.
      if (supplied !== undefined && detach) await markDetached(runtime, ctx.storage, sessionID);
      return supplied;
    });
    if (result !== undefined) event.result = result;
  } catch (error) {
    warn(`Supplying the compaction for session ${sessionID} failed; OpenCode summarizes on its own`, error);
  }
}

interface CatchUp {
  om: ObservationalMemory;
  sessionID: string;
  signal: AbortSignal;
  model: ActorModel;
  writer: ReturnType<typeof failureWatch>['writer'];
}

// The kept range stays unobserved: OpenCode shows it as checkpoint text, and the driver keeps a
// plugin checkpoint while a unit older than it is unobserved. A detach observes it too: nothing
// would later, and OpenCode cuts tool output in that text to about 1,250 characters.
async function catchUp(
  runtime: Runtime,
  event: SessionCompaction,
  state: SessionState,
  memo: TurnMemo,
  units: UnitDraft[],
  detach: boolean,
): Promise<SessionCompaction['result']> {
  const { sessionID } = event;
  // Read inside the mutex: an interrupt or a clear replaces the controller.
  const signal = state.abort.signal;
  const om = runtime.engine(sessionID);
  const model = { provider: event.model.providerID, modelId: event.model.id };
  const { stored } = await runtime.mirror.sync(sessionID, units);
  const byId = new Map(stored.map(message => [message.id, message]));
  const watch = failureWatch(runtime.status, sessionID);
  const step: CatchUp = { om, sessionID, signal, model, writer: watch.writer };
  try {
    const outcome = await om.getTokenCounter().runWithModelContext(model, async () => {
      let record = await om.getOrCreateRecord(sessionID, resourceIdOf(sessionID));
      const tail = await unobservedTail(om, sessionID, record.lastObservedAt, new Set(byId.keys()));
      const copies = [...stored, ...tail];
      record = await activate(step, listOf(om, sessionID, copies, record));
      const unobserved = new Set(om.getUnobservedMessages(stored, record).map(message => message.id));
      const range = keptRange(om, units, byId, unobserved);
      const kept =
        range.observe || detach ? new Set<string>() : new Set(units.slice(range.start).map(unit => unit.hostId));
      const before = listOf(
        om,
        sessionID,
        copies.filter(message => !kept.has(message.id)),
        record,
      );
      const result = await observeBefore(step, before, memo, watch);
      await reportStatus(runtime, om, sessionID, listOf(om, sessionID, copies, result.record).get.all.db(), state.step);
      return { ...result, keep: range.start };
    });
    if (signal.aborted) return undefined;
    if (outcome.status === 'failed') {
      reportFailure(runtime, sessionID, memo, watch.failure);
      return undefined;
    }
    if (outcome.status === 'paused' || !outcome.record.activeObservations || !outcome.record.lastObservedAt) {
      return undefined;
    }
    const lead = detach ? await standalone(om, sessionID) : undefined;
    return compactionResult(
      units,
      outcome.keep,
      new Date(outcome.record.lastObservedAt).getTime(),
      request => fitRequest(om, request),
      lead,
    );
  } catch (error) {
    if (isAbort(error, signal)) return undefined;
    warn(`Catching up memory for session ${sessionID} before compaction failed`, error);
    runtime.status.set(sessionID, {
      lastError: { message: `${texts.COMPACTION_FALLBACK} ${messageOf(error)}`, at: Date.now() },
    });
    return undefined;
  }
}

function listOf(
  om: ObservationalMemory,
  sessionID: string,
  copies: MastraDBMessage[],
  record: Awaited<ReturnType<ObservationalMemory['getOrCreateRecord']>>,
): MessageList {
  return buildMessageList({ om, list: emptyList(sessionID), copies, live: new Map(), record });
}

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

async function observeBefore(
  step: CatchUp,
  list: MessageList,
  memo: TurnMemo,
  watch: ReturnType<typeof failureWatch>,
): Promise<{
  status: 'observed' | 'paused' | 'failed';
  record: Awaited<ReturnType<ObservationalMemory['getOrCreateRecord']>>;
}> {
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

// The engine's failure part already gave the status store an entry naming the model's role.
function reportFailure(
  runtime: Runtime,
  sessionID: string,
  memo: TurnMemo,
  failure: ReturnType<typeof failureWatch>['failure'],
): void {
  const now = Date.now();
  if (failure === undefined) {
    runtime.status.set(sessionID, { lastError: { message: texts.COMPACTION_FALLBACK, at: now } });
    return;
  }
  memo.pausedUntil = now + PAUSE_MS;
  runtime.status.set(sessionID, {
    lastError: { message: pauseMessage(memo.pausedUntil, failure, memo.timeZone), at: now },
  });
}

interface KeptRange {
  /** Index of the first kept unit; `units.length` when nothing is kept. */
  start: number;
  /**
   * Only the newest unit is kept and it is observed too: it is already covered, or alone larger
   * than {@link KEEP_TOKENS}. OpenCode cuts tool output in checkpoint text to 1,250 characters.
   */
  observe: boolean;
}

/**
 * The oldest unit such that the units from it on fit {@link KEEP_TOKENS}. Never at or before a
 * checkpoint (it adds no recent text) or a unit the record covers. Call it after activation.
 */
function keptRange(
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
    // A unit with no stored copy (an image-only message) is covered by nothing: keep it.
    if (unit.origin === 'checkpoint' || (copy !== undefined && !unobserved.has(unit.hostId))) break;
    const size = copy === undefined ? 0 : counter.countMessage(copy);
    if (tokens + size > KEEP_TOKENS) {
      if (start < units.length) break;
      return { start: start - 1, observe: true };
    }
    tokens += size;
    start -= 1;
  }
  // Keep a covered newest unit anyway: without a `keepID` OpenCode keeps up to 15,000 tokens.
  const newest = units.at(-1);
  if (start === units.length && newest !== undefined && newest.origin !== 'checkpoint') {
    return { start: units.length - 1, observe: true };
  }
  return { start, observe: false };
}

function fitRequest(om: Pick<ObservationalMemory, 'getTokenCounter'>, request: string): string {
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
 * The result replaces OpenCode's summary call, its `keepID` wins, and its `metadata` comes back on
 * the checkpoint message (core/src/session/compaction.ts, runner/to-llm-message.ts).
 * The request that opened the turn is stored in the metadata every time, so a later compaction
 * can carry it when no user unit is in view, and goes into the summary when it falls before
 * `keepID`, since an overflow retry sees only the checkpoint.
 */
function compactionResult(
  units: UnitDraft[],
  keep: number,
  cursor: number,
  fit: (request: string) => string = request => request,
  lead?: string,
): NonNullable<SessionCompaction['result']> {
  const opener = turnOpener(units);
  const openerAt = opener === undefined ? -1 : units.indexOf(opener);
  const whole = opener?.origin === 'user' ? textOf(opener) : carriedRequest(opener);
  const request = whole === undefined ? undefined : fit(whole);
  const keepID = units[keep]?.hostId;
  // A detach runs between turns, where the request usually has its final reply already.
  const last = units.at(-1);
  const answered =
    lead !== undefined &&
    last?.role === 'assistant' &&
    units.indexOf(last) > openerAt &&
    !last.parts.some(part => part.type === 'tool-invocation');
  const kept = request !== undefined && ((opener?.origin === 'user' && openerAt >= keep) || answered);
  const summary = [
    lead ?? (keepID === undefined ? SUMMARY_ALONE : SUMMARY_KEPT),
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

// The observations as the model read them in the system prompt (`formatObservationsForContext` in
// the engine), as one text: the engine splits its chunks there, so their boundary lines go.
async function standalone(om: ObservationalMemory, sessionID: string): Promise<string> {
  const { observations, currentTask, suggestedResponse } = await readObservations(om, sessionID);
  const text = readableLines(optimizeObservationsForContext(observations ?? ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return [
    SUMMARY_DETACHED,
    ...(text ? [text] : []),
    ...(currentTask ? [`Current task:\n${currentTask}`] : []),
    ...(suggestedResponse ? [`Suggested next response:\n${suggestedResponse}`] : []),
  ].join('\n\n');
}

function carriedRequest(checkpoint: UnitDraft | undefined): string | undefined {
  const own = checkpoint?.metadata?.[CHECKPOINT_METADATA_KEY];
  const request = typeof own === 'object' && own !== null ? (own as { request?: unknown }).request : undefined;
  return typeof request === 'string' && request !== '' ? request : undefined;
}

function textOf(unit: UnitDraft): string | undefined {
  const text = unit.parts.flatMap(part => (part.type === 'text' ? [(part as { text: string }).text] : [])).join('\n');
  return text === '' ? undefined : text;
}
