import type { MastraDBMessage, MessageList } from '@mastra/core/agent';
import type { BufferedObservationChunk, ObservationalMemoryRecord } from '@mastra/core/storage';

const OBSERVATION_CURSOR_METADATA_KEY = '__mastra_observation_cursor';

type DurableObservationCursor = { lastObservedAt: string; messageIds: string[] };

function parseDurableObservationCursor(record: ObservationalMemoryRecord): DurableObservationCursor | undefined {
  const value = record.metadata?.[OBSERVATION_CURSOR_METADATA_KEY];
  if (!value || typeof value !== 'object') return undefined;
  const cursor = value as Partial<DurableObservationCursor>;
  if (typeof cursor.lastObservedAt !== 'string' || !Array.isArray(cursor.messageIds)) return undefined;
  if (!cursor.messageIds.every(id => typeof id === 'string')) return undefined;
  return { lastObservedAt: cursor.lastObservedAt, messageIds: cursor.messageIds };
}

export function getDurableObservedMessageIds(record: ObservationalMemoryRecord): string[] {
  const cursor = parseDurableObservationCursor(record);
  if (!cursor || !record.lastObservedAt) return [];
  return cursor.lastObservedAt === new Date(record.lastObservedAt).toISOString() ? cursor.messageIds : [];
}

export function withDurableObservationCursor(record: ObservationalMemoryRecord): ObservationalMemoryRecord {
  if (!record.lastObservedAt) return record;
  const lastObservedAt = new Date(record.lastObservedAt).toISOString();
  const existing = parseDurableObservationCursor(record);
  const messageIds = [
    ...new Set([
      ...(existing?.lastObservedAt === lastObservedAt ? existing.messageIds : []),
      ...(Array.isArray(record.observedMessageIds) ? record.observedMessageIds : []),
    ]),
  ];
  return {
    ...record,
    metadata: {
      ...(record.metadata ?? {}),
      [OBSERVATION_CURSOR_METADATA_KEY]: { lastObservedAt, messageIds },
    },
  };
}

export function remapDurableObservedMessageIds(
  record: ObservationalMemoryRecord,
  messageIdMap: Record<string, string>,
): void {
  const cursor = parseDurableObservationCursor(record);
  if (!cursor) return;
  record.metadata = {
    ...(record.metadata ?? {}),
    [OBSERVATION_CURSOR_METADATA_KEY]: {
      ...cursor,
      messageIds: cursor.messageIds.map(id => messageIdMap[id]).filter((id): id is string => Boolean(id)),
    },
  };
}

/**
 * Find the index of the last completed observation boundary (end marker) in a message's parts.
 * Returns -1 if no completed observation is found.
 */
export function findLastCompletedObservationBoundary(message: MastraDBMessage): number {
  const parts = message.content?.parts;
  if (!parts || !Array.isArray(parts)) return -1;

  // Search from the end to find the most recent end marker
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i] as { type?: string; data?: { operationType?: string } };
    // Reflection markers live on the user message but do not observe its parts.
    if (part?.type === 'data-om-observation-end' && part.data?.operationType !== 'reflection') {
      return i;
    }
  }
  return -1;
}

/**
 * Get unobserved parts from a message.
 * If the message has a completed observation (start + end), only return parts after the end.
 * If observation is in progress (start without end), include parts before the start.
 * Otherwise, return all parts.
 */
export function getUnobservedParts(message: MastraDBMessage): MastraDBMessage['content']['parts'] {
  const parts = message.content?.parts;
  if (!parts || !Array.isArray(parts)) return [];

  const endMarkerIndex = findLastCompletedObservationBoundary(message);
  if (endMarkerIndex === -1) {
    // No completed observation - all parts are unobserved
    // (This includes the case where observation is in progress)
    return parts.filter(p => {
      const part = p as { type?: string };
      // Exclude start markers that are in progress
      return part?.type !== 'data-om-observation-start';
    });
  }

  // Return only parts after the end marker (excluding start/end/failed markers)
  return parts.slice(endMarkerIndex + 1).filter(p => {
    const part = p as { type?: string };
    return !part?.type?.startsWith('data-om-observation-');
  });
}

/**
 * Check if a message has any unobserved parts.
 */
export function hasUnobservedParts(message: MastraDBMessage): boolean {
  return getUnobservedParts(message).length > 0;
}

/**
 * Whether the observation boundary is identified by something other than its timestamp, so a message in the
 * boundary's own millisecond can be decided by id: the record lists observed ids (an id it does not list is
 * unobserved), or the thread cursor sits exactly on the boundary.
 */
export function isBoundaryMessageKnown(
  record: ObservationalMemoryRecord,
  cursor?: { createdAt: string; id: string },
): boolean {
  if (!record.lastObservedAt) return false;
  if (Array.isArray(record.observedMessageIds) && record.observedMessageIds.length > 0) return true;
  if (getDurableObservedMessageIds(record).length > 0) return true;
  return cursor?.createdAt === new Date(record.lastObservedAt).toISOString();
}

/** The record's observed ids. Some older records stored something other than an array. */
export function getListedMessageIds(record: ObservationalMemoryRecord): string[] {
  return Array.isArray(record.observedMessageIds) ? record.observedMessageIds : [];
}

/** Where observation stopped. `ids` names every observed message when `id` alone does not. */
export type ObservedMessageCursor = { createdAt: string; id: string; ids?: string[] };

/**
 * Compute a cursor pointing at the latest message by createdAt, naming every message in that millisecond.
 * Used to derive a stable observation boundary for replay pruning.
 */
export function getLastObservedMessageCursor(messages: MastraDBMessage[]): ObservedMessageCursor | undefined {
  let latest: MastraDBMessage | undefined;
  for (const msg of messages) {
    if (!msg?.id || !msg.createdAt) continue;
    if (!latest || new Date(msg.createdAt).getTime() > new Date(latest.createdAt!).getTime()) {
      latest = msg;
    }
  }
  if (!latest) return undefined;
  const createdAt = new Date(latest.createdAt!).toISOString();
  const ids = messages
    .filter(msg => msg?.id && msg.createdAt && new Date(msg.createdAt).toISOString() === createdAt)
    .map(msg => msg.id);
  return { createdAt, id: latest.id, ...(ids.length > 1 ? { ids } : {}) };
}

/** Keeps the messages an earlier cursor named when observation stopped in the same millisecond again. */
export function mergeObservedMessageCursor(
  next: ObservedMessageCursor | undefined,
  previous: ObservedMessageCursor | undefined,
): ObservedMessageCursor | undefined {
  if (!next || previous?.createdAt !== next.createdAt) return next;
  return { ...next, ids: [...new Set([...getCursorIds(previous), ...getCursorIds(next)])] };
}

function getCursorIds(cursor: ObservedMessageCursor): string[] {
  return [cursor.id, ...(cursor.ids ?? [])];
}

/**
 * Copies the ids a thread's cursor names onto the record, for a copy of the record whose own thread
 * has no cursor.
 */
export function withCursorMessageIds(
  record: ObservationalMemoryRecord,
  cursor: ObservedMessageCursor | undefined,
): ObservationalMemoryRecord {
  if (!cursor || !record.lastObservedAt || cursor.createdAt !== new Date(record.lastObservedAt).toISOString()) {
    return record;
  }
  return {
    ...record,
    observedMessageIds: [...new Set([...getListedMessageIds(record), ...getCursorIds(cursor)])],
  };
}

/**
 * Check if a message is at or before a cursor (by createdAt then id).
 */
export function isMessageAtOrBeforeCursor(msg: MastraDBMessage, cursor: ObservedMessageCursor): boolean {
  if (!msg.createdAt) return false;
  const msgIso = new Date(msg.createdAt).toISOString();
  if (msgIso < cursor.createdAt) return true;
  if (msgIso === cursor.createdAt && getCursorIds(cursor).includes(msg.id)) return true;
  return false;
}

type MessagePart = NonNullable<MastraDBMessage['content']['parts']>[number];

/**
 * Return the toolCallId of a tool-invocation part in the given state, or undefined.
 */
function getToolInvocationId(part: MessagePart, state: 'call' | 'result'): string | undefined {
  if (part?.type !== 'tool-invocation') return undefined;
  if (part.toolInvocation.state !== state) return undefined;
  return part.toolInvocation.toolCallId || undefined;
}

function collectPendingToolResultIds(allMessages: MastraDBMessage[], observedIds?: Set<string>): Set<string> {
  const pendingToolResultIds = new Set<string>();

  for (const msg of allMessages) {
    if (!msg?.id) continue;
    if (observedIds?.has(msg.id)) continue;

    const parts = msg.content?.parts;
    if (!parts || !Array.isArray(parts)) continue;

    for (const part of parts) {
      const id = getToolInvocationId(part, 'result');
      if (id) pendingToolResultIds.add(id);
    }
  }

  return pendingToolResultIds;
}

function hasPendingToolResultPair(message: MastraDBMessage, pendingToolResultIds: Set<string>): boolean {
  if (pendingToolResultIds.size === 0) return false;

  const parts = message.content?.parts;
  if (!parts || !Array.isArray(parts)) return false;

  return parts.some(part => {
    const id = getToolInvocationId(part, 'call');
    return id !== undefined && pendingToolResultIds.has(id);
  });
}

function collectPendingToolResultIdsAfterMarker(
  allMessages: MastraDBMessage[],
  markerMessageIndex: number,
  markerMessage: MastraDBMessage,
): Set<string> {
  const pendingToolResultIds = new Set<string>();
  const unobservedMarkerParts = getUnobservedParts(markerMessage);

  if (unobservedMarkerParts.length > 0) {
    collectPendingToolResultIds(
      [{ ...markerMessage, content: { ...markerMessage.content, parts: unobservedMarkerParts } }],
      undefined,
    ).forEach(id => pendingToolResultIds.add(id));
  }

  collectPendingToolResultIds(allMessages.slice(markerMessageIndex + 1), undefined).forEach(id =>
    pendingToolResultIds.add(id),
  );

  return pendingToolResultIds;
}

function getUnobservedPartsPreservingToolCallPairs(message: MastraDBMessage): MastraDBMessage['content']['parts'] {
  const parts = message.content?.parts;
  if (!parts || !Array.isArray(parts)) return [];

  const endMarkerIndex = findLastCompletedObservationBoundary(message);
  if (endMarkerIndex === -1) {
    return getUnobservedParts(message);
  }

  const unobservedParts = getUnobservedParts(message);
  const unobservedResultIds = new Set<string>();

  for (const part of unobservedParts) {
    const id = getToolInvocationId(part, 'result');
    if (id) unobservedResultIds.add(id);
  }

  if (unobservedResultIds.size === 0) {
    return unobservedParts;
  }

  // A kept call has to travel with the signed reasoning block it was decided in.
  // Providers reject (or re-bill) a replayed tool call whose thinking signature was
  // pruned, and the prune would otherwise drop that block as "observed" (GRWTH-1926).
  const preserved: MastraDBMessage['content']['parts'] = [];
  let pendingReasoning: number[] = [];
  let toolSinceReasoning = false;
  let keptAnything = false;

  for (let i = 0; i < endMarkerIndex; i++) {
    const part = parts[i]!;
    const id = getToolInvocationId(part, 'call');
    if (id !== undefined && unobservedResultIds.has(id)) {
      for (const index of pendingReasoning) preserved.push(parts[index]!);
      pendingReasoning = [];
      toolSinceReasoning = true;
      preserved.push(part);
      keptAnything = true;
      continue;
    }
    // Only reasoning from the same step as a kept call is replayed; a file, image or other
    // part in between means the block belongs to an already-observed step. Text does not end
    // the run: a step writes its thinking, then text, then the call, and pruning the block out
    // of that turn leaves the call at the start of the turn, which Anthropic rejects. A sibling
    // call from the same step does not end the block either: parallel calls share one signed
    // run, and only the one whose result is still pending survives the prune. A sibling that
    // already completed is stored in result state, so tool invocations in any state keep it.
    // A step marker or a new signed run after a tool invocation starts a later step, whose
    // calls must not inherit the earlier step's signature.
    if (part?.type === 'reasoning' && hasReplayableReasoningMetadata(part)) {
      if (toolSinceReasoning) pendingReasoning = [];
      toolSinceReasoning = false;
      pendingReasoning.push(i);
      continue;
    }
    if (part?.type === 'tool-invocation') {
      toolSinceReasoning = true;
      continue;
    }
    if (part?.type === 'step-start') {
      if (toolSinceReasoning) pendingReasoning = [];
      continue;
    }
    if (part?.type === 'text') continue;
    pendingReasoning = [];
  }

  return keptAnything ? [...preserved, ...unobservedParts] : unobservedParts;
}

/**
 * Reasoning part metadata a provider can replay (a signature, redacted payload, item id).
 * Mirrors `hasReplayableReasoningMetadata` in `@mastra/core`'s message-list utils.
 */
function hasReplayableReasoningMetadata(part: { type?: string; providerMetadata?: unknown }): boolean {
  const metadata = part.providerMetadata;
  if (!metadata || typeof metadata !== 'object') return false;
  return Object.values(metadata as Record<string, unknown>).some(
    value =>
      !!value &&
      typeof value === 'object' &&
      REPLAYABLE_REASONING_KEYS.some(key => key in (value as Record<string, unknown>)),
  );
}

const REPLAYABLE_REASONING_KEYS = [
  'signature',
  'redactedData',
  'itemId',
  'reasoningEncryptedContent',
  'thoughtSignature',
];

/**
 * Get the messages Observational Memory is allowed to work with.
 *
 * Messages supplied through the `context` option and the synthetic `om-continuation`
 * message are prompt-only input. Core's persistence contract already treats context as
 * never-persist, while the continuation remains memory-sourced so it can stay in the live
 * actor prompt.
 *
 * OM builds its windows from `get.all.db()`, which includes both categories, and then seals
 * and persists candidates directly. Excluding them here keeps OM's observation, buffering,
 * persistence, and token accounting consistent with their ephemeral contract.
 */
export function getObservableMessages(messageList: MessageList): MastraDBMessage[] {
  const contextMessageIds = messageList.makeMessageSourceChecker().context;
  return messageList.get.all.db().filter(message => {
    return message.id !== 'om-continuation' && !contextMessageIds.has(message.id);
  });
}

/**
 * Safely extract buffered observation chunks from a record.
 * Handles both array and JSON-string formats, returning empty array if malformed.
 */
/**
 * Filter out already-observed messages from the in-memory context.
 * Uses marker-boundary pruning (preferred) or record-based fallback.
 *
 * The `fallbackCursor` is optional — callers that need it should resolve it
 * from thread metadata before calling this function.
 */
export function filterObservedMessages(opts: {
  messageList: MessageList;
  record?: ObservationalMemoryRecord;
  useMarkerBoundaryPruning?: boolean;
  fallbackCursor?: { createdAt: string; id: string };
  preserveMessageIds?: Set<string>;
}): void {
  const { messageList, record } = opts;
  const allMessages = getObservableMessages(messageList);
  const useMarkerBoundaryPruning = opts.useMarkerBoundaryPruning ?? true;
  const preserveMessageIds = opts.preserveMessageIds ?? new Set<string>();
  const observedIds = new Set<string>([
    ...(Array.isArray(record?.observedMessageIds) ? record.observedMessageIds : []),
    ...(record ? getDurableObservedMessageIds(record) : []),
  ]);

  let markerMessageIndex = -1;
  let markerMessage: MastraDBMessage | null = null;

  for (let i = allMessages.length - 1; i >= 0; i--) {
    const msg = allMessages[i];
    if (!msg) continue;
    if (findLastCompletedObservationBoundary(msg) !== -1) {
      markerMessageIndex = i;
      markerMessage = msg;
      break;
    }
  }

  if (useMarkerBoundaryPruning && markerMessage && markerMessageIndex !== -1) {
    const pendingToolResultIds = collectPendingToolResultIdsAfterMarker(allMessages, markerMessageIndex, markerMessage);
    const messagesToRemove: string[] = [];
    for (let i = 0; i < markerMessageIndex; i++) {
      const msg = allMessages[i];
      if (
        msg?.id &&
        msg.id !== 'om-continuation' &&
        !preserveMessageIds.has(msg.id) &&
        !hasPendingToolResultPair(msg, pendingToolResultIds)
      ) {
        messagesToRemove.push(msg.id);
      }
    }

    if (messagesToRemove.length > 0) {
      messageList.removeByIds(messagesToRemove, { pruned: true });
    }

    const unobserved = getUnobservedPartsPreservingToolCallPairs(markerMessage);
    if (unobserved.length === 0) {
      if (markerMessage.id) messageList.removeByIds([markerMessage.id], { pruned: true });
    } else if (unobserved.length < (markerMessage.content?.parts?.length ?? 0)) {
      markerMessage.content.parts = unobserved;
    }
  } else if (record) {
    const pendingToolResultIds = collectPendingToolResultIds(allMessages, observedIds);
    const derivedCursor =
      opts.fallbackCursor ??
      getLastObservedMessageCursor(allMessages.filter(msg => !!msg?.id && observedIds.has(msg.id) && !!msg.createdAt));
    const lastObservedAt = record.lastObservedAt;
    const messagesToRemove: string[] = [];

    for (const msg of allMessages) {
      if (!msg?.id || msg.id === 'om-continuation' || preserveMessageIds.has(msg.id)) continue;
      const hasPendingPair = hasPendingToolResultPair(msg, pendingToolResultIds);

      if (observedIds.has(msg.id)) {
        if (hasPendingPair) {
          continue;
        }
        messagesToRemove.push(msg.id);
        continue;
      }

      if (derivedCursor && isMessageAtOrBeforeCursor(msg, derivedCursor)) {
        if (hasPendingPair) continue;
        messagesToRemove.push(msg.id);
        continue;
      }

      if (lastObservedAt && msg.createdAt) {
        const msgTime = new Date(msg.createdAt).getTime();
        const boundaryTime = new Date(lastObservedAt).getTime();
        // The ids and cursor above already dropped the observed messages in the boundary's own millisecond.
        // The timestamp decides only when neither identifies the boundary.
        if (msgTime < boundaryTime || (msgTime === boundaryTime && !isBoundaryMessageKnown(record, derivedCursor))) {
          if (hasPendingPair) continue;
          messagesToRemove.push(msg.id);
        }
      }
    }

    if (messagesToRemove.length > 0) {
      messageList.removeByIds(messagesToRemove, { pruned: true });
    }
  }
}

export function getBufferedChunks(
  record: Pick<ObservationalMemoryRecord, 'bufferedObservationChunks'> | null | undefined,
): BufferedObservationChunk[] {
  if (!record?.bufferedObservationChunks) return [];
  if (Array.isArray(record.bufferedObservationChunks)) return record.bufferedObservationChunks;
  if (typeof record.bufferedObservationChunks === 'string') {
    try {
      const parsed = JSON.parse(record.bufferedObservationChunks);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Sort threads by their oldest unobserved message.
 * Returns thread IDs in order from oldest to most recent.
 */
/**
 * Combine active and buffered observations for the buffering observer context.
 */
export function combineObservationsForBuffering(
  activeObservations: string | undefined,
  bufferedObservations: string | undefined,
): string | undefined {
  if (!activeObservations && !bufferedObservations) return undefined;
  if (!activeObservations) return bufferedObservations;
  if (!bufferedObservations) return activeObservations;
  return `${activeObservations}\n\n--- BUFFERED (pending activation) ---\n\n${bufferedObservations}`;
}

export function sortThreadsByOldestMessage(messagesByThread: Map<string, MastraDBMessage[]>): string[] {
  return Array.from(messagesByThread.entries())
    .map(([threadId, messages]) => ({
      threadId,
      oldestTimestamp: Math.min(...messages.map(m => (m.createdAt ? new Date(m.createdAt).getTime() : Date.now()))),
    }))
    .sort((a, b) => a.oldestTimestamp - b.oldestTimestamp)
    .map(t => t.threadId);
}

/**
 * Strip any thread tags that the Observer might have added.
 * Thread attribution is handled externally by the system, not by the Observer.
 */
export function stripThreadTags(observations: string): string {
  // Match <thread ...> and </thread> via a single bounded pattern. Using
  // a \b word boundary after "thread" prevents the engine from starting
  // a hot path at every "<thread..." position in the input, which is how
  // the polynomial worst case materialises on attacker-crafted strings.
  return observations.replace(/<\/?thread\b[^>]{0,1024}>/gi, '').trim();
}
