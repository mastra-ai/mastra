import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import type { ChunkType } from '@mastra/core/stream';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
import type { MastraDBMessageMetadata } from '../lib/mastra-db';
import { isRecord } from './extract-tasks';

const liveClientMessageId = (message: MastraDBMessage): string | undefined => {
  const clientMessageId = message.content.metadata?.[CLIENT_MESSAGE_ID_KEY];
  return typeof clientMessageId === 'string' ? clientMessageId : undefined;
};

// A stored user signal keeps the sender's metadata under `metadata.signal.metadata`.
const storedClientMessageId = (message: MastraDBMessage): string | undefined => {
  const signal = message.content.metadata?.signal;
  const clientMessageId =
    isRecord(signal) && isRecord(signal.metadata) ? signal.metadata[CLIENT_MESSAGE_ID_KEY] : undefined;
  return typeof clientMessageId === 'string' ? clientMessageId : undefined;
};

type Part = MastraDBMessage['content']['parts'][number];

/** The step a run is streaming: the message it is saved in, and when the server started it, by the server's clock. */
export type StreamedStep = { runId: string; messageId: string; startedAt?: number };

const TOOL_CALL_CHUNKS = new Set<string>([
  'tool-call',
  'tool-call-input-streaming-start',
  'tool-call-delta',
  'tool-call-input-streaming-end',
]);

const WRITING_CHUNKS = new Set<string>([
  'text-start',
  'text-delta',
  'text-end',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'reasoning-signature',
  'redacted-reasoning',
  'source',
  'file',
]);

const isDataPart = (part: Part) => part.type.startsWith('data-');

// The server stamps the parts it stores. The ones the page builds from the stream have no time.
const isStoredPart = (part: Part) => 'createdAt' in part || 'updatedAt' in part;

const isStoredSince = (part: Part, startedAt: number) =>
  'createdAt' in part && typeof part.createdAt === 'number' && part.createdAt >= startedAt;

// Tells which step a part is from. A tool call can't: resuming a run stamps its older ones again. Nor can a step's
// marker, which is stored before the step starts, nor a data part, which can be stored before the step's text is.
const isWritingSince = (part: Part, startedAt: number) =>
  part.type !== 'tool-invocation' && part.type !== 'step-start' && !isDataPart(part) && isStoredSince(part, startedAt);

const isSameData = (part: Part, other: { type: string; data?: unknown }) =>
  part.type === other.type && 'data' in part && JSON.stringify(part.data) === JSON.stringify(other.data);

const isSamePart = (part: Part, other: Part) =>
  part.type === 'tool-invocation'
    ? other.type === 'tool-invocation' && part.toolInvocation.toolCallId === other.toolInvocation.toolCallId
    : isDataPart(part) && isSameData(part, other);

/**
 * Whether the conversation holds what this chunk adds, from history. A stream opened mid-run sends again every step
 * that hasn't finished, and one that waits on the user is stored by then: added again, it would show twice. A step's
 * text, reasoning and tool calls are stored together once the model wrote them all, so one stored part tells for the step.
 */
export const isStoredChunk = (chunk: ChunkType, conversation: MastraDBMessage[], step: StreamedStep | undefined) => {
  const isToolCall = TOOL_CALL_CHUNKS.has(chunk.type);
  const isWriting = WRITING_CHUNKS.has(chunk.type);
  if (!step || !(isToolCall || isWriting || chunk.type.startsWith('data-'))) return false;
  const parts = conversation.find(message => message.id === step.messageId)?.content.parts ?? [];
  const { startedAt = Infinity } = step;
  if (isWriting) return parts.some(part => isWritingSince(part, startedAt));
  if (isToolCall) {
    const { toolCallId } = (chunk as { payload: { toolCallId: string } }).payload;
    return parts.some(
      part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === toolCallId && isStoredPart(part),
    );
  }
  return parts.some(part => isStoredSince(part, startedAt) && isSameData(part, chunk));
};

/**
 * A reply the page streamed before history arrived, with the steps history holds from before that. A stream opened
 * mid-run leaves out the steps that were saved, and sends all of the ones after: history gives the first, the stream
 * the rest.
 */
const withStoredSteps = (live: MastraDBMessage, stored: MastraDBMessage, streamedFrom?: number): MastraDBMessage => {
  const { parts } = live.content;
  // Built on the stored reply already.
  if (parts.some(isStoredPart)) return live;
  const isStepStreamed = streamedFrom !== undefined;
  // The stream didn't say when the steps it sent started, so which of the stored ones they are can't be told.
  if (!isStepStreamed && !parts.every(isDataPart)) return live;

  const end = isStepStreamed ? stored.content.parts.findIndex(part => isWritingSince(part, streamedFrom)) : -1;
  const before = (end === -1 ? stored.content.parts : stored.content.parts.slice(0, end)).filter(
    part => !parts.some(streamed => isSamePart(part, streamed)),
  );
  // The step's own marker, at most: the page streamed the whole reply.
  if (before.every(part => part.type === 'step-start')) return live;

  const metadata = { ...stored.content.metadata } as MastraDBMessageMetadata;
  if (isStepStreamed) {
    // What the reply waits for belongs to its last step. The stream sends that one, and what became of it.
    delete metadata.pendingToolApprovals;
    delete metadata.requireApprovalMetadata;
    delete metadata.suspendedTools;
  }
  return {
    ...live,
    content: {
      ...live.content,
      parts: [...before, ...parts],
      metadata: { ...metadata, ...live.content.metadata },
    },
  };
};

export const mergeHistoryIntoConversation = ({
  conversation,
  history,
  previousHistory,
  activeRunId,
  latestRunId,
  streamedFrom,
}: {
  conversation: MastraDBMessage[];
  history: MastraDBMessage[];
  previousHistory: MastraDBMessage[];
  /**
   * The run still streaming when history was read. The stream that follows
   * history re-sends that run's unsaved steps, so its live copies give way to
   * the stored ones (or are dropped) and the stream rebuilds the rest once.
   */
  activeRunId?: string;
  /**
   * The latest run the page follows, running or not. What the page holds of any other run and the server didn't store
   * (what a run that failed wrote, and why it failed) is over: it stays under the message it came after, above what was
   * stored since, so the latest run goes on into its own message.
   */
  latestRunId?: string;
  /** When the first step the page streamed of each message started, by message id. */
  streamedFrom?: ReadonlyMap<string, number>;
}): MastraDBMessage[] => {
  const previousById = new Map(previousHistory.map(message => [message.id, message]));
  const fromActiveRun = (message: MastraDBMessage) =>
    !!activeRunId && message.role === 'assistant' && message.content.metadata?.runId === activeRunId;
  const live = conversation.filter(message => previousById.get(message.id) !== message && !fromActiveRun(message));
  const liveById = new Map(live.map(message => [message.id, message]));
  const liveClientMessageIds = new Set(live.flatMap(message => liveClientMessageId(message) ?? []));
  const historyIds = new Set(history.map(message => message.id));
  const storedClientMessageIds = new Set(history.flatMap(message => storedClientMessageId(message) ?? []));

  const mergedHistory = history.map(message => {
    const liveCopy = liveById.get(message.id);
    if (liveCopy) {
      return liveCopy.role === 'assistant'
        ? withStoredSteps(liveCopy, message, streamedFrom?.get(message.id))
        : liveCopy;
    }
    const clientMessageId = storedClientMessageId(message);
    if (!clientMessageId || !liveClientMessageIds.has(clientMessageId)) return message;
    // Rows key on the client id; keeping it stops the user row remounting mid-answer.
    return {
      ...message,
      content: {
        ...message.content,
        metadata: { ...message.content.metadata, [CLIENT_MESSAGE_ID_KEY]: clientMessageId },
      },
    };
  });
  const unstoredLive = live.filter(message => {
    const clientMessageId = liveClientMessageId(message);
    return !historyIds.has(message.id) && !(clientMessageId && storedClientMessageIds.has(clientMessageId));
  });
  const ended = new Set(
    unstoredLive.filter(message => {
      const runId = message.content.metadata?.runId;
      return !!latestRunId && message.role === 'assistant' && typeof runId === 'string' && runId !== latestRunId;
    }),
  );
  if (ended.size === 0) return [...mergedHistory, ...unstoredLive];

  // Where a page message is in history: under its id, or under the client id it was stored with.
  const storedAt = new Map<string, number>();
  const storedClientAt = new Map<string, number>();
  mergedHistory.forEach((message, index) => {
    storedAt.set(message.id, index);
    const clientMessageId = storedClientMessageId(message);
    if (clientMessageId) storedClientAt.set(clientMessageId, index);
  });
  const indexOf = (message: MastraDBMessage) => {
    const clientMessageId = liveClientMessageId(message);
    return storedAt.get(message.id) ?? (clientMessageId ? storedClientAt.get(clientMessageId) : undefined) ?? -1;
  };
  // What is over of other runs, by the stored message it came after on the page (-1: none).
  const under = new Map<number, MastraDBMessage[]>();
  let after = -1;
  for (const message of conversation) {
    if (!ended.has(message)) after = Math.max(after, indexOf(message));
    else if (under.has(after)) under.get(after)!.push(message);
    else under.set(after, [message]);
  }

  return [
    ...(under.get(-1) ?? []),
    ...mergedHistory.flatMap((message, index) => [message, ...(under.get(index) ?? [])]),
    ...unstoredLive.filter(message => !ended.has(message)),
  ];
};

/**
 * History that arrives when a dropped subscription reopens. The page may be
 * shorter than what is on screen, so keep every message in place and only
 * swap the interrupted run's live copies for the stored ones; the stream that
 * follows re-sends that run's unsaved steps. Stored messages that are new
 * (saved while disconnected) are appended.
 */
export const mergeReconnectHistory = ({
  conversation,
  history,
  runId,
}: {
  conversation: MastraDBMessage[];
  history: MastraDBMessage[];
  runId?: string;
}): MastraDBMessage[] => {
  const historyById = new Map(history.map(message => [message.id, message]));
  const kept = conversation.flatMap(message => {
    const fromRun = !!runId && message.role === 'assistant' && message.content.metadata?.runId === runId;
    if (!fromRun) return [message];
    const stored = historyById.get(message.id);
    return stored ? [stored] : [];
  });
  const keptIds = new Set(kept.map(message => message.id));
  const keptClientIds = new Set(kept.flatMap(message => liveClientMessageId(message) ?? []));
  const added = history.filter(message => {
    if (keptIds.has(message.id)) return false;
    const clientMessageId = storedClientMessageId(message);
    return !(clientMessageId && keptClientIds.has(clientMessageId));
  });
  return [...kept, ...added];
};
