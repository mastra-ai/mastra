import { MessageList } from '@mastra/core/agent';
import { OBSERVATION_CONTINUATION_HINT } from '@mastra/memory/processors';
import type { MemoryContextProvider } from '@mastra/memory/processors';
import { PRESET } from '../config.js';
import { compactionCeiling } from '../host/compaction-ceiling.js';
import type { ModelLimit } from '../host/compaction-ceiling.js';
import { userText } from '../host/context-request.js';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import { MIN_MESSAGE_TOKENS } from '../rpc.js';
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

/**
 * The context-window guard: when the blocking points of both thresholds plus OpenCode's system
 * and tools pass the compaction ceiling, the observation threshold is scaled down so OM blocks and
 * observes before OpenCode compacts. Never below {@link MIN_MESSAGE_TOKENS}, never above what the
 * user asked for.
 */
export function guardThresholds(requested: Thresholds, limit: ModelLimit | undefined): Thresholds {
  const ceiling = compactionCeiling(limit);
  if (!Number.isFinite(ceiling)) return requested;
  const room = ceiling - SYSTEM_AND_TOOLS_TOKENS - PRESET.reflection.blockAfter * requested.observationTokens;
  const fits = Math.floor(room / PRESET.observation.blockAfter);
  if (requested.messageTokens <= fits) return requested;
  return { ...requested, messageTokens: Math.max(MIN_MESSAGE_TOKENS, fits) };
}

/**
 * What identifies a message list for retry detection. OpenCode rows never change once the next
 * step starts, so the ids and part counts are enough.
 */
export function fingerprint(units: UnitDraft[]): string {
  return units.map((unit) => `${unit.role[0]}${unit.hostId}:${unit.parts.length}`).join('|');
}

/**
 * The unit that opened the current user turn: the newest user unit, else the newest checkpoint.
 * A checkpoint counts only when no user unit is in view, as on an overflow retry, where the
 * in-flight request is folded into the checkpoint text.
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
 * The units the engine must treat as this turn's input and response: every unit from the turn
 * opener on, minus those a previous step already drained. The processor keeps the user message in
 * its input bucket until step 1 drains it, so the user message is still protected at step 1
 * (packages/memory/src/processors/observational-memory/observation-turn/step.ts).
 */
export function classify(
  units: UnitDraft[],
  opener: UnitDraft | undefined,
  step: number,
  drained: ObservationTurn['drainedPartKeys'],
): Map<string, LiveSource> {
  const live = new Map<string, LiveSource>();
  if (opener === undefined) return live;
  for (const unit of units.slice(units.indexOf(opener))) {
    if (step > 0 && drained.has(unit.hostId)) continue;
    live.set(unit.hostId, unit.role === 'user' ? 'input' : 'response');
  }
  return live;
}

/** A deep copy of drained part keys, so a snapshot does not change when `prepare()` records more. */
export function cloneKeys(keys: ObservationTurn['drainedPartKeys']): ObservationTurn['drainedPartKeys'] {
  return new Map([...keys].map(([id, set]) => [id, new Set(set)]));
}

/**
 * Stored units that are not in the hook's view but may still be unobserved: everything at or
 * after the record's cursor. After an OpenCode compaction the rows from `keepID` on exist only as
 * text inside the checkpoint, and the engine must still see them to observe them.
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
 * The engine's message list for one call: stored copies, live units in the input and response
 * buckets without merging (an assistant unit is one OpenCode row and must keep its id), the rest
 * as memory.
 */
export function buildMessageList(
  list: MessageList,
  copies: MastraDBMessage[],
  live: ReadonlyMap<string, LiveSource>,
): MessageList {
  list.add(
    copies.filter((message) => !live.has(message.id)),
    'memory',
  );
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
export interface ContextParts {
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

/** The user message placed before the first raw message once observations stand in for history. */
export function continuationMessage(volatile: string[]): HookMessage {
  return userText([`<system-reminder>${OBSERVATION_CONTINUATION_HINT}</system-reminder>`, ...volatile].join('\n\n'));
}

/**
 * Ids of checkpoint units the plugin wrote whose content the observations already cover: the
 * stored cursor is older than the record's newest observation. Other checkpoints carry no
 * numeric cursor and stay as ordinary user units.
 */
export function coveredCheckpoints(
  units: UnitDraft[],
  stored: ReadonlyMap<string, MastraDBMessage>,
  lastObservedAt: Date | undefined,
): Set<string> {
  const covered = new Set<string>();
  if (lastObservedAt === undefined) return covered;
  for (const unit of units) {
    if (unit.origin !== 'checkpoint') continue;
    const own = (stored.get(unit.hostId)?.content.metadata as Record<string, unknown> | undefined)?.[
      CHECKPOINT_METADATA_KEY
    ];
    const cursor = typeof own === 'object' && own !== null ? (own as { cursor?: unknown }).cursor : undefined;
    if (typeof cursor === 'number' && lastObservedAt.getTime() > cursor) covered.add(unit.hostId);
  }
  return covered;
}

/**
 * The temporal gap reminder for each user unit, keyed by the hook message it goes before.
 *
 * The gap is measured to the stored unit just before the user unit among the units in the hook's
 * view, ordered by stored time. That set changes only when OpenCode compacts, so the text stays
 * identical from call to call; adding the unobserved tail would change it whenever the cursor
 * passes a unit the hook no longer shows. Computed before `prepare()`, which appends marker
 * parts to the copies.
 */
export function reminders(
  messages: HookMessage[],
  units: UnitDraft[],
  stored: ReadonlyMap<string, MastraDBMessage>,
  timeZone: string,
): Map<HookMessage, { unitId: string; message: HookMessage }> {
  const ordered = units
    .flatMap((unit) => {
      const copy = stored.get(unit.hostId);
      return copy === undefined ? [] : [{ unit, copy }];
    })
    .sort((a, b) => new Date(a.copy.createdAt).getTime() - new Date(b.copy.createdAt).getTime());
  const result = new Map<HookMessage, { unitId: string; message: HookMessage }>();
  ordered.forEach(({ unit, copy }, index) => {
    if (unit.origin !== 'user' || index === 0) return;
    const reminder = temporalGapReminder([ordered[index - 1]!.copy, copy], unit.hostId, timeZone);
    const first = messages[Math.min(...unit.hookIndexes)];
    if (reminder !== undefined && first !== undefined) {
      result.set(first, { unitId: unit.hostId, message: temporalGapHookMessage(reminder) });
    }
  });
  return result;
}

/** Puts each surviving user unit's reminder directly before its first hook message. */
export function withReminders(
  messages: HookMessage[],
  found: ReadonlyMap<HookMessage, { unitId: string; message: HookMessage }>,
  survivors: ReadonlySet<string>,
): HookMessage[] {
  if (found.size === 0) return messages;
  return messages.flatMap((message) => {
    const reminder = found.get(message);
    return reminder !== undefined && survivors.has(reminder.unitId) ? [reminder.message, message] : [message];
  });
}
