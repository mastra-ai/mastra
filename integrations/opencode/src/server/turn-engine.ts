import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { omEventFromChunk } from '@mastra/core/memory/om-events';
import { OBSERVATION_CONTINUATION_HINT, stripObservationGroups } from '@mastra/memory/processors';
import type { MemoryContextProvider, ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionContext, SessionRequestMessage } from '@opencode/plugin/promise/session';
import { PRESET } from '../config.js';
import type { Thresholds } from '../config.js';
import { MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type { Role } from './agents.js';
import { resourceIdOf } from './mirror.js';
import type { ObservationTurn } from './runtime.js';
import { errorLine } from './status.js';
import type { StatusStore } from './status.js';
import { temporalGapHookMessage } from './temporal.js';
import type { LiveSource } from './turn-state.js';
import { CHECKPOINT_METADATA_KEY } from './units.js';
import type { UnitDraft } from './units.js';

export type HostModel = SessionContext['model'];

/** Unknown limits are 0 or missing. */
export interface ModelLimit {
  context?: number;
  input?: number;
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

type EngineRecord = Parameters<ObservationalMemory['getUnobservedMessages']>[1];

/** Mastra Code's `DEFAULT_OBS_THRESHOLD` (mastracode/sdk/src/constants.ts); the guard lowers it alone no further. */
export const GUARD_MESSAGE_FLOOR = 30_000;

/**
 * How long blocking Observer and Reflector calls are skipped after one failed for good. OpenCode
 * already retried it inside `session.generate`, and the engine has no cooldown of its own.
 */
export const PAUSE_MS = 5 * 60 * 1000;

export function systemText(text: string): SessionContext['system'][number] {
  return { type: 'text', text };
}

/** A user message the plugin adds; it has no id, so the next call never takes it for a row. */
function userText(text: string): SessionRequestMessage {
  return { role: 'user', content: [{ type: 'text', text }] } as unknown as SessionRequestMessage;
}

// Subagent and helper sessions carry a `parentID` (core/src/session/session.ts).
export async function parentOf(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  const session = await ctx.session.get({ sessionID });
  return session.parentID ?? undefined;
}

export async function modelLimit(ctx: Plugin.Context, model: HostModel): Promise<ModelLimit | undefined> {
  const models = (await ctx.model.list()).data;
  return models.find(entry => entry.providerID === model.providerID && entry.id === model.id)?.limit;
}

/**
 * Assumes the default `compaction.buffer`: the plugin context cannot read config, so a larger
 * user buffer compacts earlier than the guard expects. `Infinity` for an unknown window.
 */
function compactionCeiling(limit: ModelLimit | undefined): number {
  const input = limit?.input ?? 0;
  const context = limit?.context ?? 0;
  const window = input > 0 && context > 0 ? Math.min(input, context) : input || context;
  if (window <= 0) return Number.POSITIVE_INFINITY;
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
}

/**
 * The context-window guard: both blocking points, system and tools, and one more step must fit
 * under OpenCode's compaction ceiling. Lowers `observation.messageTokens` down to
 * {@link GUARD_MESSAGE_FLOOR}, then scales both thresholds, clamped to their minimums. Undefined
 * when even the minimums do not fit; an unknown window applies no guard.
 */
export function guardThresholds(requested: Thresholds, limit: ModelLimit | undefined): Thresholds | undefined {
  const ceiling = compactionCeiling(limit);
  if (!Number.isFinite(ceiling)) return requested;
  const budget = (ceiling - STEP_GROWTH_TOKENS - SYSTEM_AND_TOOLS_TOKENS) / ESTIMATE_SKEW;
  const observationBlock = PRESET.observation.blockAfter;
  const reflectionBlock = PRESET.reflection.blockAfter;
  // Plain multipliers: no engine exists yet, and the lowering solves back from blocking point to threshold.
  const need = (messageTokens: number, observationTokens: number) =>
    observationBlock * messageTokens + reflectionBlock * observationTokens;
  if (need(requested.messageTokens, requested.observationTokens) <= budget) return requested;

  const floor = Math.min(requested.messageTokens, GUARD_MESSAGE_FLOOR);
  const lowered = Math.floor((budget - reflectionBlock * requested.observationTokens) / observationBlock);
  if (lowered >= floor) return { ...requested, messageTokens: lowered };

  const factor = budget / need(floor, requested.observationTokens);
  const messageTokens = Math.max(MIN_MESSAGE_TOKENS, Math.floor(floor * factor));
  let observationTokens = Math.max(MIN_OBSERVATION_TOKENS, Math.floor(requested.observationTokens * factor));
  if (need(messageTokens, observationTokens) > budget) {
    observationTokens = Math.floor((budget - observationBlock * messageTokens) / reflectionBlock);
  }
  if (observationTokens < MIN_OBSERVATION_TOKENS) return undefined;
  return { messageTokens, observationTokens };
}

/** Rows never change once the next step starts, so ids and part counts identify a list. */
export function fingerprint(units: UnitDraft[]): string {
  return units.map(unit => `${unit.role[0]}${unit.hostId}:${unit.parts.length}`).join('|');
}

/** The newest user unit, else the newest checkpoint (an overflow retry shows only the checkpoint). */
export function turnOpener(units: UnitDraft[]): UnitDraft | undefined {
  return units.findLast(unit => unit.origin === 'user') ?? units.findLast(unit => unit.origin === 'checkpoint');
}

/**
 * Step 0 when the opener changed. After a restart, an opener the mirror just stored starts a turn:
 * a wrong step 0 costs a cache break, a wrong step > 0 skips activation and reflection.
 */
export function nextStep(input: {
  opener: UnitDraft | undefined;
  lastUserId: string | undefined;
  previousStep: number;
  added: ReadonlySet<string>;
}): number {
  const { opener, lastUserId, previousStep, added } = input;
  if (opener === undefined) return previousStep + 1;
  if (lastUserId === undefined) return added.has(opener.hostId) ? 0 : 1;
  return opener.hostId === lastUserId ? previousStep + 1 : 0;
}

/**
 * Units the model has not read, which the engine protects. The processor keeps the user message
 * in its input bucket until step 1 drains it (observation-turn/step.ts), so a checkpoint opener
 * is unread at steps 0 and 1 only. After a restart the newest tool step's results are unread.
 */
export function classifyLive(input: {
  units: UnitDraft[];
  opener: UnitDraft | undefined;
  step: number;
  drained: ObservationTurn['drainedPartKeys'];
  read?: ReadonlySet<string>;
  added: ReadonlySet<string>;
  restarted: boolean;
}): Map<string, LiveSource> {
  const { units, opener, step, drained, read, added, restarted } = input;
  const live = new Map<string, LiveSource>();
  const mark = (unit: UnitDraft) => live.set(unit.hostId, unit.role === 'user' ? 'input' : 'response');
  if (opener !== undefined) {
    for (const unit of units.slice(units.indexOf(opener))) {
      if (unit === opener && unit.origin === 'checkpoint' && step > 1) continue;
      if (step === 0 || (!drained.has(unit.hostId) && !read?.has(unit.hostId))) mark(unit);
    }
  }
  for (const unit of units) if (added.has(unit.hostId)) mark(unit);
  if (restarted) {
    const newest = units.findLastIndex(unit => unit.role === 'assistant');
    const calledTools = newest !== -1 && units[newest]!.parts.some(part => part.type === 'tool-invocation');
    const from = newest === -1 ? 0 : calledTools ? newest : newest + 1;
    for (const unit of units.slice(from)) mark(unit);
  }
  return live;
}

/**
 * Whether the previous call's reply did not complete: nothing the model wrote is new (a failed
 * reply leaves no text row), or an interrupt came and the newest new assistant unit is text only.
 * It also fires after a completed reply with no text, a compaction, a revert or an idle-time
 * interrupt; that costs one call of raw output next to its observation and loses nothing, so do
 * not tighten it.
 */
export function previousReplyUnfinished(
  units: UnitDraft[],
  lastView: ReadonlySet<string> | undefined,
  interrupted: boolean,
): boolean {
  if (lastView === undefined) return false;
  const fresh = units.filter(unit => !lastView.has(unit.hostId));
  if (fresh.length === 0) return false;
  const newest = fresh.findLast(unit => unit.role === 'assistant');
  if (newest === undefined) return true;
  return interrupted && !newest.parts.some(part => part.type === 'tool-invocation');
}

export function cloneKeys(keys: ObservationTurn['drainedPartKeys']): ObservationTurn['drainedPartKeys'] {
  return new Map([...keys].map(([id, set]) => [id, new Set(set)]));
}

/**
 * Stored units outside the hook's view at or after the cursor, cloned. Without a cursor it reads
 * the whole thread: attach needs every backlog row, which the engine's `loadUnobservedMessages`
 * would cut to its history window.
 */
export async function unobservedTail(
  om: ObservationalMemory,
  sessionID: string,
  lastObservedAt: Date | undefined,
  inView: ReadonlySet<string>,
): Promise<MastraDBMessage[]> {
  const { messages } = await om.getStorage().listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
    ...(lastObservedAt === undefined ? {} : { filter: { dateRange: { start: lastObservedAt } } }),
  });
  return messages.filter(message => !inView.has(message.id)).map(message => structuredClone(message));
}

/**
 * Fills the engine's list as the processor starts a turn: unobserved copies as memory, the
 * retention floor, live units whole and unmerged. Plugin checkpoints never go in.
 *
 * Contract for writers outside the `context` hook (idle mirroring, attach, fork copies): a unit
 * stamped at or before the record's cursor counts as observed and never reaches the engine or the
 * model, so stamp units after the cursor unless an observation really covers them.
 */
export function buildMessageList(input: {
  om: ObservationalMemory;
  list: MessageList;
  copies: MastraDBMessage[];
  live: ReadonlyMap<string, LiveSource>;
  record: EngineRecord;
  floorIds?: readonly string[];
}): MessageList {
  const { om, list, live, record, floorIds = [] } = input;
  const copies = input.copies.filter(message => !isPluginCheckpoint(message));
  const rest = copies.filter(message => !live.has(message.id));
  const memory = om.getUnobservedMessages(rest, record);
  const kept = new Set(memory.map(message => message.id));
  const floor = new Set(floorIds);
  for (const message of rest) if (floor.has(message.id) && !kept.has(message.id)) memory.push(message);
  list.add(memory, 'memory');
  for (const message of copies) {
    const source = live.get(message.id);
    if (source !== undefined) list.add(message, source, { merge: false });
  }
  return list;
}

export function emptyList(sessionID: string): MessageList {
  return new MessageList({ threadId: sessionID, resourceId: resourceIdOf(sessionID) });
}

/** Saves sealed buffer candidates; `getContext` is never called because the turn starts without a provider. */
export function memoryProvider(om: ObservationalMemory, sessionID: string): MemoryContextProvider {
  return {
    async getContext() {
      return {
        systemMessage: undefined,
        messages: [],
        hasObservations: false,
        omRecord: null,
        continuationMessage: undefined,
        otherThreadsContext: undefined,
      };
    },
    async persistMessages(messages, generatedMessageIds) {
      await om.persistMessages(messages, sessionID, resourceIdOf(sessionID), undefined, generatedMessageIds);
    },
  };
}

interface ContextParts {
  system: string[];
  volatile: string[];
}

/**
 * Splits `buildContextSystemMessages` output into the preamble and chunks (system parts) and the
 * sections that change after every observation (continuation message), so the host's cache hint
 * lands on the last chunk. `stripGroups` (recall off): the engine renders group tags left from
 * recall-on raw until a reflection.
 */
export function splitContext(parts: string[] | undefined, hasObservations: boolean, stripGroups = false): ContextParts {
  if (!hasObservations || parts === undefined || parts.length === 0) return { system: [], volatile: [] };
  const [preamble, ...rest] = parts;
  const chunks = rest
    .filter(part => part.startsWith('<observations>'))
    .map(chunk => (stripGroups ? stripObservationGroups(chunk) : chunk));
  return {
    system: [preamble!, ...chunks],
    volatile: rest.filter(part => !part.startsWith('<observations>')),
  };
}

export const REVERT_NOTE =
  'The conversation was reverted to an earlier point; observations written after that point may describe work that was undone. Prefer the messages that follow when they disagree.';

export function continuationMessage(volatile: string[], reverted = false): SessionRequestMessage {
  return userText(
    [
      `<system-reminder>${OBSERVATION_CONTINUATION_HINT}</system-reminder>`,
      ...(reverted ? [REVERT_NOTE] : []),
      ...volatile,
    ].join('\n\n'),
  );
}

/**
 * A checkpoint the plugin wrote (numeric `mastra-om.cursor`). It stands in for rows the mirror
 * still holds, so the engine never observes it. OpenCode's own checkpoints stay user units: their
 * summary may be the only trace of history the plugin never saw.
 */
export function isPluginCheckpoint(message: MastraDBMessage | undefined): boolean {
  const own = (message?.content.metadata as Record<string, unknown> | undefined)?.[CHECKPOINT_METADATA_KEY];
  return typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number';
}

/** Plugin checkpoints that can leave: not live, and no older stored unit still unobserved. */
export function coveredCheckpoints(input: {
  units: UnitDraft[];
  stored: ReadonlyMap<string, MastraDBMessage>;
  live: ReadonlyMap<string, LiveSource>;
  /** A function because it scans every copy, and only a checkpoint in view needs it. */
  unobserved: () => MastraDBMessage[];
}): Set<string> {
  const { units, stored, live, unobserved } = input;
  const covered = new Set<string>();
  let oldestUnobserved: number | undefined;
  for (const unit of units) {
    const copy = stored.get(unit.hostId);
    if (copy === undefined || !isPluginCheckpoint(copy) || live.has(unit.hostId)) continue;
    oldestUnobserved ??= oldest(unobserved());
    if (oldestUnobserved < new Date(copy.createdAt).getTime()) continue;
    covered.add(unit.hostId);
  }
  return covered;
}

// Plugin checkpoints are never observed, so an older one would hold every later one back.
function oldest(messages: MastraDBMessage[]): number {
  let result = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    if (!isPluginCheckpoint(message)) result = Math.min(result, new Date(message.createdAt).getTime());
  }
  return result;
}

interface GapReminder {
  unitId: string;
  message: SessionRequestMessage;
}

export interface CachedReminders {
  reminders: GapReminder[];
  firstIndex: ReadonlyMap<string, number>;
}

/**
 * Temporal gap reminders for user units after a pause, measured among the units in view only, so
 * the text stays identical from call to call. Computed before `prepare()` appends markers.
 */
export function gapReminders(
  units: UnitDraft[],
  stored: ReadonlyMap<string, MastraDBMessage>,
  timeZone: string,
): CachedReminders {
  const ordered = units
    .flatMap(unit => {
      const copy = stored.get(unit.hostId);
      return copy === undefined ? [] : [{ unit, copy, at: new Date(copy.createdAt).getTime() }];
    })
    .sort((a, b) => a.at - b.at);
  const reminders: GapReminder[] = [];
  const firstIndex = new Map<string, number>();
  ordered.forEach(({ unit, copy }, index) => {
    if (unit.origin !== 'user' || index === 0) return;
    const message = temporalGapHookMessage(ordered[index - 1]!.copy, copy, timeZone);
    if (message === undefined) return;
    reminders.push({ unitId: unit.hostId, message });
    firstIndex.set(unit.hostId, firstOf(unit));
  });
  return { reminders, firstIndex };
}

function firstOf(unit: UnitDraft): number {
  let first = Number.POSITIVE_INFINITY;
  for (const index of unit.hookIndexes) first = Math.min(first, index);
  return first;
}

/** Puts each surviving reminder before its unit's first message; an id-less message can shift a cached position. */
export function withReminders(
  messages: SessionRequestMessage[],
  original: SessionRequestMessage[],
  firstIndex: ReadonlyMap<string, number>,
  reminders: GapReminder[],
  survivors: ReadonlySet<string>,
): SessionRequestMessage[] {
  if (reminders.length === 0) return messages;
  const idOf = (message: SessionRequestMessage | undefined) => (message as { id?: string } | undefined)?.id;
  const before = new Map<SessionRequestMessage, SessionRequestMessage>();
  for (const reminder of reminders) {
    if (!survivors.has(reminder.unitId)) continue;
    let first = original[firstIndex.get(reminder.unitId) ?? -1];
    if (idOf(first) !== reminder.unitId) first = original.find(message => idOf(message) === reminder.unitId);
    if (first !== undefined) before.set(first, reminder.message);
  }
  return messages.flatMap(message => {
    const reminder = before.get(message);
    return reminder === undefined ? [message] : [reminder, message];
  });
}

export interface ModelFailure {
  role: Role;
  error: string;
}

// A blocking call that failed for good. Background buffering reports `om_buffering_failed` and a
// cancelled call reports nothing, so both are left out.
function finalModelFailure(part: unknown): ModelFailure | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const { type, data } = part as { type?: unknown; data?: unknown };
  if (typeof type !== 'string' || typeof data !== 'object' || data === null) return undefined;
  const event = omEventFromChunk({ type, data } as Parameters<typeof omEventFromChunk>[0]);
  if (event?.type !== 'om_observation_failed' && event?.type !== 'om_reflection_failed') return undefined;
  const raw = data as { retrying?: unknown; failureKind?: unknown };
  if (raw.retrying === true) return undefined;
  if (raw.failureKind !== 'observer-model' && raw.failureKind !== 'reflector-model') return undefined;
  return { role: raw.failureKind === 'observer-model' ? 'observer' : 'reflector', error: withoutRepeat(event.error) };
}

// Mastra's formatOmError should not repeat the text; drop this when it stops.
function withoutRepeat(text: string): string {
  for (let index = text.indexOf(': '); index !== -1; index = text.indexOf(': ', index + 1)) {
    if (text.slice(0, index) === text.slice(index + 2)) return text.slice(0, index);
  }
  return text;
}

/**
 * The session's status writer, noting final model failures while `capturing` is on. Background
 * work keeps the writer after the call returns, so set `capturing` only around `prepare()`.
 */
export function failureWatch(status: StatusStore, sessionID: string) {
  const writer = status.writer(sessionID);
  const watch = {
    capturing: false,
    failure: undefined as ModelFailure | undefined,
    writer: {
      async custom(part: unknown) {
        if (watch.capturing) watch.failure ??= finalModelFailure(part);
        await writer.custom(part);
      },
    },
  };
  return watch;
}

export type EngineStatus = Awaited<ReturnType<ObservationalMemory['getStatus']>>;

/** Whether `prepare()` could block: pending at the observation `blockAfter`, or observations at the reflection level. */
export function couldBlock(status: EngineStatus, reflectionBlockAt: number | undefined): boolean {
  const observationBlock = status.observationBlockAfter ?? status.threshold;
  const observationTokens = status.record.observationTokenCount ?? 0;
  return status.pendingTokens >= observationBlock || observationTokens >= (reflectionBlockAt ?? Infinity);
}

export function pauseMessage(until: number, failure: ModelFailure, timeZone: string): string {
  const time = new Date(until).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  });
  const agent = failure.role === 'observer' ? 'Observer' : 'Reflector';
  return (
    `Memory is paused until ${time} because the ${agent} model failed (${errorLine(failure.error)}). ` +
    `Check that model's provider settings and key; memory tries again after that time.`
  );
}
