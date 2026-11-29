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

export const mergeHistoryIntoConversation = ({
  conversation,
  history,
  previousHistory,
  activeRunId,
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

  return [...mergedHistory, ...unstoredLive];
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
