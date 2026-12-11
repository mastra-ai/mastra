import { MessageList } from '@mastra/core/agent';
import { OBSERVATION_CONTINUATION_HINT } from '@mastra/memory/processors';
import type { MemoryContextProvider } from '@mastra/memory/processors';
import { PRESET } from '../config.js';
import { compactionCeiling } from '../host/compaction-ceiling.js';
import type { ModelLimit } from '../host/compaction-ceiling.js';
import { ESTIMATE_SKEW, STEP_GROWTH_TOKENS, userText } from '../host/context-request.js';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import { MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type {
  HookMessage,
  MastraDBMessage,
  ObservationalMemory,
  ObservationTurn,
  Thresholds,
  UnitDraft,
} from './contracts.js';
import { resourceIdOf } from './mirror.js';
import { temporalGapHookMessage, temporalGapReminder } from './temporal.js';
import type { LiveSource } from './turn-state.js';

// The steps of one `context` call that do not orchestrate: step numbering, the engine's message
// list, the split of the engine's context output, and the reminders. `turn.ts` runs them in order.

/** Tokens kept free for OpenCode's own system prompt and tool definitions (design plan, "Config preset"). */
const SYSTEM_AND_TOOLS_TOKENS = 30_000;

/** The engine's record, as `getUnobservedMessages` takes it. */
type EngineRecord = Parameters<ObservationalMemory['getUnobservedMessages']>[1];

/**
 * The observation threshold the guard lowers alone before it scales both thresholds: the value
 * Mastra Code ships (mastracode/sdk/src/agents/memory.ts). Below it a small window would buffer
 * every thousand tokens or so while observations kept their full room.
 */
const GUARD_MESSAGE_FLOOR = 30_000;

/**
 * The context-window guard. OM must block and observe before OpenCode compacts, so the blocking
 * points of both thresholds, OpenCode's system prompt and tools, and one more agent step must fit
 * under the compaction ceiling in OpenCode's token estimate (see `STEP_GROWTH_TOKENS` and
 * `ESTIMATE_SKEW` in src/host/context-request.ts).
 *
 * In this order: `observation.messageTokens` is lowered alone, since it holds raw messages the
 * observations can replace, but not below {@link GUARD_MESSAGE_FLOOR}; if the budget still does
 * not fit, both thresholds are scaled by the same factor from there; each is clamped to its
 * minimum, and the reflection threshold is lowered further if the clamp pushed the sum over.
 * Undefined when even both minimums do not fit, so the window is too small for memory. An
 * unknown window applies no guard.
 */
export function guardThresholds(requested: Thresholds, limit: ModelLimit | undefined): Thresholds | undefined {
  const ceiling = compactionCeiling(limit);
  if (!Number.isFinite(ceiling)) return requested;
  const budget = (ceiling - STEP_GROWTH_TOKENS - SYSTEM_AND_TOOLS_TOKENS) / ESTIMATE_SKEW;
  const observationBlock = PRESET.observation.blockAfter;
  const reflectionBlock = PRESET.reflection.blockAfter;
  /** Tokens both blocking points take for a pair of thresholds. */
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

/**
 * What identifies a message list for retry detection. Rows never change once the next step
 * starts (src/host/context-request.ts), so the ids and part counts are enough.
 */
export function fingerprint(units: UnitDraft[]): string {
  return units.map((unit) => `${unit.role[0]}${unit.hostId}:${unit.parts.length}`).join('|');
}

/**
 * The unit that opened the current user turn: the newest user unit, else the newest checkpoint.
 * A checkpoint counts only when no user unit is in view, as on an overflow retry, where the
 * in-flight request is folded into the checkpoint text (src/host/context-request.ts).
 */
export function turnOpener(units: UnitDraft[]): UnitDraft | undefined {
  return units.findLast((unit) => unit.origin === 'user') ?? units.findLast((unit) => unit.origin === 'checkpoint');
}

/**
 * The step number of a call that is not a retry. Step 0 starts a user turn: the turn opener
 * changed. After a restart the driver has no previous opener, so an opener the mirror has just
 * stored starts a turn and one it already held continues one; guessing step 0 wrongly would only
 * cost a cache break, guessing step > 0 wrongly would skip activation and reflection.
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
 * The units the model has not read, which the engine takes as this turn's input and response and
 * protects from cleanup. Text the model wrote is never among them. A unit is unread until the
 * model answered a request that held it:
 * - every unit new to the mirror in this call, wherever it sits, which covers a queued or steered
 *   user message arriving with output the model never saw;
 * - every unit of the current turn a previous step has not drained (the processor keeps the user
 *   message in its input bucket until step 1 drains it,
 *   packages/memory/src/processors/observational-memory/observation-turn/step.ts); a checkpoint
 *   that opens the turn counts as read after step 1, as that user message would;
 * - after a restart, when no drained parts were carried, the newest assistant unit if it called
 *   tools and everything after it: the model wrote that unit after reading what came before, but
 *   it has not read the unit's own tool results.
 */
export function classifyLive(input: {
  units: UnitDraft[];
  opener: UnitDraft | undefined;
  step: number;
  drained: ObservationTurn['drainedPartKeys'];
  /** Units a finished step after step 0 already sent as live; read like drained ones. */
  read?: ReadonlySet<string>;
  added: ReadonlySet<string>;
  restarted: boolean;
}): Map<string, LiveSource> {
  const { units, opener, step, drained, read, added, restarted } = input;
  const live = new Map<string, LiveSource>();
  /**
   * Marks a unit live in the bucket its role belongs to. An assistant unit holding only text is
   * never live: the model wrote it, so it has read it.
   */
  const mark = (unit: UnitDraft) => {
    if (unit.role === 'assistant' && !unit.parts.some((part) => part.type === 'tool-invocation')) return;
    live.set(unit.hostId, unit.role === 'user' ? 'input' : 'response');
  };
  if (opener !== undefined) {
    for (const unit of units.slice(units.indexOf(opener))) {
      // A checkpoint that opens the turn is unread at steps 0 and 1 like a user message. A
      // plugin checkpoint is never drained (see `isPluginCheckpoint`), so the step number ends it.
      if (unit === opener && unit.origin === 'checkpoint' && step > 1) continue;
      if (step === 0 || (!drained.has(unit.hostId) && !read?.has(unit.hostId))) mark(unit);
    }
  }
  for (const unit of units) if (added.has(unit.hostId)) mark(unit);
  if (restarted) {
    const newest = units.findLastIndex((unit) => unit.role === 'assistant');
    const calledTools = newest !== -1 && units[newest]!.parts.some((part) => part.type === 'tool-invocation');
    const from = newest === -1 ? 0 : calledTools ? newest : newest + 1;
    for (const unit of units.slice(from)) mark(unit);
  }
  return live;
}

/**
 * Whether this call retries a reply whose stream failed partway: after step 0, the newest unit new
 * to the call is an assistant unit without tool invocations, and no user unit came with it
 * (src/host/context-request.ts). The model never finished reading the previous step's output
 * then, so the caller keeps that step's live units live.
 */
export function isPartialReplyRetry(units: UnitDraft[], added: ReadonlySet<string>, step: number): boolean {
  if (step === 0) return false;
  const fresh = units.filter((unit) => added.has(unit.hostId));
  const newest = fresh.at(-1);
  return (
    newest !== undefined &&
    newest.role === 'assistant' &&
    !newest.parts.some((part) => part.type === 'tool-invocation') &&
    !fresh.some((unit) => unit.role === 'user')
  );
}

/**
 * Whether the model's reply to the previous call did not complete, so what that call sent is
 * still unread, whatever new user units came since (src/host/context-request.ts):
 * - nothing the model wrote is new: a reply that failed for any reason other than an interrupt
 *   is replayed only up to its last local tool call, so a partial reply leaves no row in view;
 * - the session was interrupted since the previous call and the newest new assistant unit holds
 *   only text: an interrupted reply keeps its partial text, which looks like a finished reply.
 * False when the previous view is unknown (first call, restart) or nothing is new (a retry).
 */
export function previousReplyUnfinished(
  units: UnitDraft[],
  lastView: ReadonlySet<string> | undefined,
  interrupted: boolean,
): boolean {
  if (lastView === undefined) return false;
  const fresh = units.filter((unit) => !lastView.has(unit.hostId));
  if (fresh.length === 0) return false;
  const newest = fresh.findLast((unit) => unit.role === 'assistant');
  if (newest === undefined) return true;
  return interrupted && !newest.parts.some((part) => part.type === 'tool-invocation');
}

/** A deep copy of drained part keys, so a snapshot does not change when `prepare()` records more. */
export function cloneKeys(keys: ObservationTurn['drainedPartKeys']): ObservationTurn['drainedPartKeys'] {
  return new Map([...keys].map(([id, set]) => [id, new Set(set)]));
}

/**
 * Stored units that are not in the hook's view but may still be unobserved: everything at or
 * after the record's cursor. After an OpenCode compaction the rows from `keepID` on exist only as
 * text inside the checkpoint (src/host/context-request.ts), and the engine must still see them to
 * observe them.
 *
 * With a cursor this reads only the unobserved tail, which the thresholds bound. Without one it
 * reads the whole thread, which is accepted: before the first observation a managed session holds
 * at most about one blocking threshold of history.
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
  // Cloned because the engine mutates list messages and some stores hand out their own objects.
  return messages.filter((message) => !inView.has(message.id)).map((message) => structuredClone(message));
}

/**
 * Fills the engine's message list for one call, as the processor starts a turn: only what the
 * engine considers unobserved goes in as memory (packages/memory/src/index.ts loads
 * `loadUnobservedMessages` for a turn), in the form the engine returns it, so a message observed
 * up to an end marker brings only its later parts. Inside a turn the units the previous step kept
 * for the retention floor stay too, as they would stay in the processor's list. Live units go in
 * whole, in their bucket, without merging: an assistant unit is one OpenCode row and keeps its id.
 *
 * `copies` are the stored copies of the hook's units plus {@link unobservedTail}; the caller may
 * pass everything it has, and the list stays as small as the unobserved window. Plugin
 * checkpoints are left out here too, so no caller can hand one to the engine.
 *
 * Contract for code that writes units into the mirror outside the `context` hook (idle
 * mirroring, attach, fork copies): a stored unit stamped at or before the record's cursor
 * (`lastObservedAt`) counts as observed, so it never reaches the engine or the model. Give such
 * units timestamps after the cursor unless an observation really covers them.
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
  const copies = input.copies.filter((message) => !isPluginCheckpoint(message));
  const rest = copies.filter((message) => !live.has(message.id));
  const memory = om.getUnobservedMessages(rest, record);
  const kept = new Set(memory.map((message) => message.id));
  const floor = new Set(floorIds);
  for (const message of rest) if (floor.has(message.id) && !kept.has(message.id)) memory.push(message);
  list.add(memory, 'memory');
  for (const message of copies) {
    const source = live.get(message.id);
    if (source !== undefined) list.add(message, source, { merge: false });
  }
  return list;
}

/** A fresh message list for the session's thread. */
export function emptyList(sessionID: string): MessageList {
  return new MessageList({ threadId: sessionID, resourceId: resourceIdOf(sessionID) });
}

/**
 * The memory provider the turn uses to save sealed buffer candidates. `getContext` exists for the
 * type only: the turn is started without a provider, which is when it would be read.
 */
export function memoryProvider(om: ObservationalMemory, sessionID: string): MemoryContextProvider {
  return {
    /** Never called; see above. */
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
    /** Upserts, so sealed candidates keep the seal metadata the next call needs. */
    async persistMessages(messages, generatedMessageIds) {
      await om.persistMessages(messages, sessionID, resourceIdOf(sessionID), undefined, generatedMessageIds);
    },
  };
}

/** The engine's context output split by where it goes in the request. */
interface ContextParts {
  /** The instructions and the observation chunks, in order; each becomes one system part. */
  system: string[];
  /** Current task, suggested response and extracted sections, for the continuation message. */
  volatile: string[];
}

/**
 * Splits `buildContextSystemMessages` output. Element 0 is the preamble with the instructions, the
 * `<observations>` chunks follow, and the sections that change after every observation come last
 * (packages/memory/src/processors/observational-memory/observational-memory.ts,
 * `formatObservationsForContext`). The volatile sections go into the continuation message, so the
 * last system part is always an observation chunk and the host's cache hint lands on it.
 */
export function splitContext(parts: string[] | undefined, hasObservations: boolean): ContextParts {
  if (!hasObservations || parts === undefined || parts.length === 0) return { system: [], volatile: [] };
  const [preamble, ...rest] = parts;
  const chunks = rest.filter((part) => part.startsWith('<observations>'));
  return {
    system: [preamble!, ...chunks],
    volatile: rest.filter((part) => !part.startsWith('<observations>')),
  };
}

/** The note the continuation message carries after a revert into observed history. */
export const REVERT_NOTE =
  'The conversation was reverted to an earlier point; observations written after that point may describe work that was undone. Prefer the messages that follow when they disagree.';

/** The user message placed before the first raw message once observations stand in for history. */
export function continuationMessage(volatile: string[], reverted = false): HookMessage {
  return userText(
    [
      `<system-reminder>${OBSERVATION_CONTINUATION_HINT}</system-reminder>`,
      ...(reverted ? [REVERT_NOTE] : []),
      ...volatile,
    ].join('\n\n'),
  );
}

/**
 * Whether a stored unit is a checkpoint the plugin wrote through the `compaction` hook: its
 * metadata carries the plugin's numeric cursor. Such a checkpoint stands in for history the
 * observations and the stored units already hold (a summary line plus OpenCode's rendering of the
 * rows from `keepID` on, which stay units in the mirror), so the engine never observes or counts
 * it. A checkpoint OpenCode wrote itself carries no cursor and stays an ordinary user unit, since
 * its summary may be the only trace of history the plugin never saw.
 */
export function isPluginCheckpoint(message: MastraDBMessage | undefined): boolean {
  const own = (message?.content.metadata as Record<string, unknown> | undefined)?.[CHECKPOINT_METADATA_KEY];
  return typeof own === 'object' && own !== null && typeof (own as { cursor?: unknown }).cursor === 'number';
}

/**
 * Ids of plugin checkpoints that can leave the request: not live (on an overflow retry the
 * checkpoint carries the in-flight request) and no stored unit older than it still unobserved,
 * since such a unit is one the checkpoint stands in for and may be reachable only through its
 * text until the engine observes it.
 */
export function coveredCheckpoints(input: {
  units: UnitDraft[];
  stored: ReadonlyMap<string, MastraDBMessage>;
  live: ReadonlyMap<string, LiveSource>;
  /**
   * The stored units the engine still considers unobserved after this call's step. A function,
   * because it scans every stored copy and only a plugin checkpoint in view needs it.
   */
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

/**
 * The oldest `createdAt` among `messages` in epoch ms, or `Infinity` for none. Plugin checkpoints
 * are skipped: they are never observed, so an older one would hold every later one back.
 */
function oldest(messages: MastraDBMessage[]): number {
  let result = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    if (!isPluginCheckpoint(message)) result = Math.min(result, new Date(message.createdAt).getTime());
  }
  return result;
}

/** A temporal reminder and the unit it goes before. */
export interface GapReminder {
  unitId: string;
  message: HookMessage;
}

/** The reminders of one message list, with the hook position of each reminded unit's first message. */
export interface CachedReminders {
  reminders: GapReminder[];
  firstIndex: ReadonlyMap<string, number>;
}

/**
 * The temporal gap reminder for each user unit that came after a pause.
 *
 * The gap is measured to the stored unit just before the user unit among the units in the hook's
 * view, ordered by stored time. That set is stable from call to call (src/host/context-request.ts),
 * so the text stays identical; adding the unobserved tail would change it whenever the cursor
 * passes a unit the hook no longer shows. Computed before `prepare()`, which appends marker parts
 * to the copies. This walks and sorts every unit in view, so the caller caches the result per
 * fingerprint.
 */
export function gapReminders(
  units: UnitDraft[],
  stored: ReadonlyMap<string, MastraDBMessage>,
  timeZone: string,
): CachedReminders {
  const ordered = units
    .flatMap((unit) => {
      const copy = stored.get(unit.hostId);
      return copy === undefined ? [] : [{ unit, copy, at: new Date(copy.createdAt).getTime() }];
    })
    .sort((a, b) => a.at - b.at);
  const reminders: GapReminder[] = [];
  const firstIndex = new Map<string, number>();
  ordered.forEach(({ unit, copy }, index) => {
    if (unit.origin !== 'user' || index === 0) return;
    const reminder = temporalGapReminder([ordered[index - 1]!.copy, copy], unit.hostId, timeZone);
    if (reminder === undefined) return;
    reminders.push({ unitId: unit.hostId, message: temporalGapHookMessage(reminder) });
    firstIndex.set(unit.hostId, firstOf(unit));
  });
  return { reminders, firstIndex };
}

/** The position of a unit's first hook message. */
function firstOf(unit: UnitDraft): number {
  let first = Number.POSITIVE_INFINITY;
  for (const index of unit.hookIndexes) first = Math.min(first, index);
  return first;
}

/**
 * Puts each surviving user unit's reminder directly before its first hook message in `original`.
 * The cached position is checked against the message's id, because an id-less message such as a
 * system update (src/host/hook-messages.ts) shifts positions without changing the fingerprint; a
 * stale position is looked up again.
 */
export function withReminders(
  messages: HookMessage[],
  original: HookMessage[],
  firstIndex: ReadonlyMap<string, number>,
  reminders: GapReminder[],
  survivors: ReadonlySet<string>,
): HookMessage[] {
  if (reminders.length === 0) return messages;
  const idOf = (message: HookMessage | undefined) => (message as { id?: string } | undefined)?.id;
  const before = new Map<HookMessage, HookMessage>();
  for (const reminder of reminders) {
    if (!survivors.has(reminder.unitId)) continue;
    let first = original[firstIndex.get(reminder.unitId) ?? -1];
    if (idOf(first) !== reminder.unitId) first = original.find((message) => idOf(message) === reminder.unitId);
    if (first !== undefined) before.set(first, reminder.message);
  }
  return messages.flatMap((message) => {
    const reminder = before.get(message);
    return reminder === undefined ? [message] : [reminder, message];
  });
}
