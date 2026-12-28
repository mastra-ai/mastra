import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { hashKey, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CLIENT_MESSAGE_ID_KEY } from '../../lib/mastra-db';
import { useMastraClient } from '../../mastra-client-context';
import { getConnectionQueryKey } from '../auth/get-client-query-key';
import { agentMessagesQueryKey } from './use-agent-messages';

export interface UseAgentThreadPreviewProps {
  agentId: string;
  threadId: string;
  /** The same as `useAgentMessages` is given: it finds the history that way, and keeps nothing without it. */
  requestContext?: Record<string, any>;
  /** `isLoading` from `useAgentMessages`, called with the same thread. */
  isHistoryLoading: boolean;
  /** The conversation from `useChat`, which starts from that history. */
  messages: MastraDBMessage[];
  /** The run still going, from `useChat`: its stream sends its messages again, so the preview stops before them. */
  activeRunId?: string;
}

interface Conversation {
  messages: MastraDBMessage[];
  activeRunId?: string;
}

/** As many messages as `useAgentMessages` loads at first, so the history that replaces a preview has the same rows. */
const MAX_PREVIEW_MESSAGES = 40;

const threadPreviewsQueryKey = (threadId: string) => ['agent-thread-preview', threadId] as const;
const previewQueryKey = (threadId: string, scope: string) => [...threadPreviewsQueryKey(threadId), scope] as const;

/** The messages before a run's first reply and the question it answers. */
function messagesBeforeRun(messages: MastraDBMessage[], runId: string): MastraDBMessage[] {
  const reply = messages.findIndex(({ role, content }) => role === 'assistant' && content.metadata?.runId === runId);
  const upToReply = reply === -1 ? messages : messages.slice(0, reply);
  return upToReply.slice(0, upToReply.findLastIndex(({ role }) => role === 'assistant') + 1);
}

/** Only what is over and stored, under its stored id: a row then stays the same element when history lands. */
function previewOf({ messages, activeRunId }: Conversation): MastraDBMessage[] {
  return (activeRunId ? messagesBeforeRun(messages, activeRunId) : messages)
    .flatMap(message => {
      const { [CLIENT_MESSAGE_ID_KEY]: _clientId, ...metadata } = message.content.metadata ?? {};
      if (metadata.status === 'pending' || metadata.status === 'error') return [];
      return [{ ...message, content: { ...message.content, metadata } }];
    })
    .slice(-MAX_PREVIEW_MESSAGES);
}

/**
 * Nothing of a deleted thread shows again. The time is noted, so a chat still showing it keeps nothing when it closes.
 */
export function dropAgentThreadPreviews(queryClient: QueryClient, threadId: string) {
  queryClient.removeQueries({ queryKey: threadPreviewsQueryKey(threadId) });
  queryClient.setQueryData(threadPreviewsQueryKey(threadId), 'deleted');
}

/**
 * Shows a reopened thread as it was left while `useAgentMessages` loads its history, then hands over to the live
 * messages. The preview is taken when the reader leaves, so it holds what was said since the thread was opened.
 *
 * A preview is only to be looked at: what it offers to act on, such as an approval, may be settled by now.
 */
export function useAgentThreadPreview({
  agentId,
  threadId,
  requestContext,
  isHistoryLoading,
  messages: live,
  activeRunId,
}: UseAgentThreadPreviewProps) {
  const queryClient = useQueryClient();
  const scope = hashKey([getConnectionQueryKey(useMastraClient()), agentId, requestContext]);
  const historyHash = hashKey(agentMessagesQueryKey({ threadId, agentId, requestContext }));

  // `useChat` takes loaded history in an effect, so the preview stays for the commit in between.
  const [wasHistoryLoading, setWasHistoryLoading] = useState(isHistoryLoading);
  useEffect(() => setWasHistoryLoading(isHistoryLoading), [isHistoryLoading]);
  const isWaiting = isHistoryLoading || wasHistoryLoading;

  const shown = useRef<Conversation | undefined>(undefined);
  useEffect(() => {
    shown.current = isWaiting ? undefined : { messages: live, activeRunId };
  }, [isWaiting, live, activeRunId]);

  // Runs as the thread closes, and as its history settles: once refused, asking again must not bring the preview back.
  useEffect(
    () => () => {
      const queryKey = previewQueryKey(threadId, scope);
      // The history request says what may be kept: it is gone from a cache emptied on sign-out.
      const history = queryClient.getQueryCache().get(historyHash)?.state;
      if (history?.status === 'error' && !history.data) queryClient.removeQueries({ queryKey, exact: true });
      if (!history?.data || !shown.current) return;
      const deletedAt = queryClient.getQueryState(threadPreviewsQueryKey(threadId))?.dataUpdatedAt ?? 0;
      if (history.dataUpdatedAt <= deletedAt) return;
      // Written anew, because writing over an entry leaves it to expire when the first one would have.
      queryClient.removeQueries({ queryKey, exact: true });
      queryClient.setQueryData(queryKey, previewOf(shown.current));
    },
    [threadId, scope, historyHash, queryClient, isHistoryLoading],
  );

  const preview = isWaiting ? queryClient.getQueryData<MastraDBMessage[]>(previewQueryKey(threadId, scope)) : undefined;
  const isPreview = preview !== undefined && preview.length > 0;
  const messages = useMemo(() => {
    if (!preview) return live;
    const previewIds = new Set(preview.map(message => message.id));
    return [...preview, ...live.filter(message => !previewIds.has(message.id))];
  }, [preview, live]);

  return { messages, isPreview };
}
