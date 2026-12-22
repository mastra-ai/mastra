import type { AgentControllerTaskSnapshot } from '@mastra/client-js';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { queryKeys } from '../api/keys';
import { createAgentControllerClient } from '../ui/domains/chat/services/agentControllerClient';

/** Latest run state written into the cache from the event stream. */
export interface AgentControllerLiveState {
  threadId?: string;
  tasks?: AgentControllerTaskSnapshot[];
  running?: boolean;
}

interface UseAgentControllerSessionSyncArgs {
  agentControllerId: string;
  sessionId: string;
  threadId?: string;
  baseUrl?: string;
  enabled?: boolean;
  sseConnected: boolean;
  liveEventGeneration: RefObject<number>;
  liveState: RefObject<AgentControllerLiveState | undefined>;
}

export function reconnectRefetchInterval(
  sseConnected: boolean,
  fetchFailureCount: number,
  running = false,
  disconnectedPolls = 0,
): false | number {
  // The stream is best-effort and does not replay events. A missed final
  // message/end event must not leave an apparently active run stale forever.
  if (sseConnected) return running ? 15_000 : false;
  if (fetchFailureCount >= 10) return false;
  // Successful state requests reset fetchFailureCount, so back off on polls made while the stream
  // stays down too; otherwise a working API with a broken stream polls every second forever (#33151).
  return Math.min(1000 * 2 ** Math.max(fetchFailureCount, disconnectedPolls), 30_000);
}

export function useAgentControllerSessionSync({
  agentControllerId,
  sessionId,
  threadId,
  baseUrl = '',
  enabled = true,
  sseConnected,
  liveEventGeneration,
  liveState,
}: UseAgentControllerSessionSyncArgs) {
  const { session } = createAgentControllerClient({
    agentControllerId,
    sessionId,
    baseUrl,
    enabled,
  });

  const disconnectedPolls = useRef(0);
  const connected = useRef(sseConnected);
  // Reset only once a reconnect commits; an abandoned render must not clear the backoff.
  useEffect(() => {
    connected.current = sseConnected;
    if (sseConnected) disconnectedPolls.current = 0;
  }, [sseConnected]);

  return useQuery({
    queryKey: queryKeys.agentControllerConnectionState(agentControllerId, sessionId, threadId),
    queryFn: async () => {
      const generationAtRequestStart = liveEventGeneration.current;
      const state = await session!.state({ threadId });
      // Read the committed connection state after the request: a poll that
      // finishes after a reconnect must not restore the disconnected backoff.
      if (!connected.current) disconnectedPolls.current++;
      const latest = liveState.current;
      const liveEventOvertookRequest = generationAtRequestStart !== liveEventGeneration.current;
      // A stream event that landed while the request was in flight is newer
      // than the response, so its tasks and running flag win over the snapshot.
      return liveEventOvertookRequest && latest && latest.threadId === threadId
        ? {
            ...state,
            ...(latest.tasks ? { tasks: latest.tasks } : {}),
            ...(typeof latest.running === 'boolean' ? { running: latest.running } : {}),
          }
        : state;
    },
    enabled: enabled && Boolean(session),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: query =>
      reconnectRefetchInterval(
        sseConnected,
        query.state.fetchFailureCount,
        query.state.data?.running === true,
        disconnectedPolls.current,
      ),
  });
}
