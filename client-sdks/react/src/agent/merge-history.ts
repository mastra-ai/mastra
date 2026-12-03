import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { CLIENT_MESSAGE_ID_KEY } from '../lib/mastra-db';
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

// The runs whose failure history holds as saved. What the page built of such a run from the stream (what it wrote) gives
// way to the stored messages, which hold why the run failed as an error part.
const runsSavedAsFailed = (history: MastraDBMessage[]): Set<string> =>
  new Set(
    history.flatMap(message => {
      const runId = message.content.metadata?.runId;
      return message.role === 'assistant' &&
        typeof runId === 'string' &&
        message.content.parts.some(part => part.type === 'error')
        ? [runId]
        : [];
    }),
  );

// The message useChat builds from a run's error chunk, saying why the run failed as text. It is never swapped for the
// saved failure: an app that draws only text reads the failure there, and one that draws error parts matches the two by
// run id.
const isFailureNotice = (message: MastraDBMessage) =>
  message.role === 'assistant' && message.content.metadata?.status === 'error';

export const mergeHistoryIntoConversation = ({
  conversation,
  history,
  previousHistory,
  activeRunId,
  latestRunId,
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
}): MastraDBMessage[] => {
  const previousById = new Map(previousHistory.map(message => [message.id, message]));
  const failedRunIds = runsSavedAsFailed(history);
  const fromStoredRun = (message: MastraDBMessage) => {
    const runId = message.content.metadata?.runId;
    return (
      message.role === 'assistant' &&
      typeof runId === 'string' &&
      (runId === activeRunId || (failedRunIds.has(runId) && !isFailureNotice(message)))
    );
  };
  const live = conversation.filter(message => previousById.get(message.id) !== message && !fromStoredRun(message));
  const liveById = new Map(live.map(message => [message.id, message]));
  const liveClientMessageIds = new Set(live.flatMap(message => liveClientMessageId(message) ?? []));
  const historyIds = new Set(history.map(message => message.id));
  const storedClientMessageIds = new Set(history.flatMap(message => storedClientMessageId(message) ?? []));

  const mergedHistory = history.map(message => {
    const liveCopy = liveById.get(message.id);
    if (liveCopy) return liveCopy;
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
 * swap the live copies of the interrupted run, and of runs whose failure the
 * history holds as saved, for the stored ones; the stream that follows
 * re-sends the interrupted run's unsaved steps. The message saying why a run
 * failed stays, after what the run saved. Stored messages that are new (saved
 * while disconnected) are appended.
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
  const failedRunIds = runsSavedAsFailed(history);
  // Each stored message is placed once. A failed run's streamed copy may carry another id than the saved one, so the
  // run's saved messages take the place of its first streamed copy, before any reply that came after it.
  const placed = new Set<MastraDBMessage>();
  const place = (messages: MastraDBMessage[]) =>
    messages.filter(message => !placed.has(message) && !!placed.add(message));
  const kept = conversation.flatMap(message => {
    const messageRunId = message.content.metadata?.runId;
    const fromRun =
      message.role === 'assistant' &&
      typeof messageRunId === 'string' &&
      (messageRunId === runId || failedRunIds.has(messageRunId));
    if (!fromRun) return [message];
    const stored = historyById.get(message.id);
    if (stored) return place([stored]);
    if (!failedRunIds.has(messageRunId)) return [];
    const saved = place(history.filter(stored => stored.content.metadata?.runId === messageRunId));
    return isFailureNotice(message) ? [...saved, message] : saved;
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
