import type { AgentPromptSuggestion } from '@mastra/client-js';
import type { RequestContext } from '@mastra/core/request-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useMastraClient } from '../../mastra-client-context';

/** Asks the server what the user is likely to send next; null when nothing is clearly likely. */
export type SuggestNextPrompt = (options: { abortSignal: AbortSignal }) => Promise<AgentPromptSuggestion | null>;

export interface UsePromptSuggestionOptions {
  /** Names the conversation, such as `['agent', agentId, threadId]`. A new scope starts with no suggestion. */
  scope: readonly unknown[];
  /** Fetches a suggestion. Leave it out where the host can't, which turns the hook off. */
  suggest?: SuggestNextPrompt;
  /** True while the agent works. Each run that ends fetches a suggestion; one that starts hides and cancels it. */
  isRunning: boolean;
  enabled?: boolean;
}

/** Every suggestion fetched in a scope sits under this key, one entry per finished turn. */
export const promptSuggestionQueryKey = (scope: readonly unknown[]) => ['prompt-suggestion', JSON.stringify(scope)];

/**
 * The message the user is likely to send next, fetched each time the agent finishes a turn in this view.
 * Opening a conversation fetches nothing: only a turn that ends here does, so viewing history costs no model call.
 */
export function usePromptSuggestion({
  scope,
  suggest,
  isRunning,
  enabled = true,
}: UsePromptSuggestionOptions): AgentPromptSuggestion | undefined {
  const queryClient = useQueryClient();
  const [, scopeKey] = promptSuggestionQueryKey(scope);
  // Counts the runs that ended in this scope; derived while rendering so the fetch starts in the same commit.
  const [turns, setTurns] = useState({ scopeKey, isRunning, ended: 0 });
  if (turns.scopeKey !== scopeKey || turns.isRunning !== isRunning) {
    const sameScope = turns.scopeKey === scopeKey;
    const runEnded = sameScope && turns.isRunning && !isRunning;
    setTurns({ scopeKey, isRunning, ended: sameScope ? turns.ended + (runEnded ? 1 : 0) : 0 });
  }
  const ended = turns.scopeKey === scopeKey ? turns.ended : 0;
  const active = enabled && Boolean(suggest) && ended > 0 && !isRunning;

  const { data } = useQuery({
    queryKey: ['prompt-suggestion', scopeKey, ended],
    queryFn: ({ signal }) => (suggest ? suggest({ abortSignal: signal }) : null),
    enabled: active,
    // One suggestion per finished turn: the next turn asks again under a new key.
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // A new run makes the pending suggestion moot; aborting it stops the model call on the server.
  useEffect(() => {
    if (isRunning) void queryClient.cancelQueries({ queryKey: ['prompt-suggestion', scopeKey] });
  }, [isRunning, scopeKey, queryClient]);

  return active ? (data ?? undefined) : undefined;
}

export interface UseAgentPromptSuggestionOptions {
  agentId: string;
  /** The memory thread the chat writes to. Without one there is nothing to suggest from. */
  threadId?: string;
  resourceId?: string;
  /** Sent with the request, so a suggester model chosen from the request context matches the chat's. */
  requestContext?: RequestContext | Record<string, unknown>;
  isRunning: boolean;
  /** Turn on only for an agent configured with `promptSuggestions`, as its details report. */
  enabled?: boolean;
}

/** {@link usePromptSuggestion} for an agent's memory thread. */
export function useAgentPromptSuggestion({
  agentId,
  threadId,
  resourceId,
  requestContext,
  isRunning,
  enabled = true,
}: UseAgentPromptSuggestionOptions): AgentPromptSuggestion | undefined {
  const client = useMastraClient();
  const suggest: SuggestNextPrompt | undefined = threadId
    ? ({ abortSignal }) =>
        client
          .getAgent(agentId)
          .suggestNextPrompt({ threadId, resourceId, requestContext, abortSignal })
          .then(response => response.suggestion)
    : undefined;
  return usePromptSuggestion({ scope: ['agent', agentId, threadId, resourceId], suggest, isRunning, enabled });
}
