import { getObservationWindowTokens } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/lib/observation-window';
import { MemoryStudioPanelContent } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-content';
import { MemoryStudioPanelError } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-error';
import { MemoryStudioPanelSkeleton } from '@mastra/playground-ui/domains/memory/components/memory-studio-panel-skeleton';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import {
  useMemoryConfig,
  useMemoryThreadMessages,
  useObservationalMemory,
  useThread,
} from '@mastra/react/hooks/memory';
import { useEffect, useEffectEvent } from 'react';
import { useMemoryTimeline, useObservationalMemoryContext } from '@/domains/agents/context';

// While observational memory observes or reflects, poll at the same cadence as
// the OM section of the Memory card so in-progress observations show up live.
const ACTIVE_POLL_INTERVAL_MS = 2000;

export interface MemoryDetailBodyProps {
  agentId: string;
  threadId: string;
}

/** Loads the thread's observations and messages for the analysis panel and keeps them fresh. */
export function MemoryDetailBody({ agentId, threadId }: MemoryDetailBodyProps) {
  const [requestContext] = useEntityRequestContext('agent', agentId);
  const { selectedTimestamp, setSelectedTimestamp } = useMemoryTimeline();
  const { isObservingFromStream, isReflectingFromStream, streamProgress, onObservationsUpdated } =
    useObservationalMemoryContext();
  const refetchInterval = isObservingFromStream || isReflectingFromStream ? ACTIVE_POLL_INTERVAL_MS : false;

  // The thread's own resource can differ from the agent for threads created elsewhere.
  const { data: thread } = useThread({
    threadId,
    agentId,
    requestContext,
    queryOptions: { enabled: Boolean(threadId) && threadId !== 'new' && Boolean(agentId) },
  });
  const { data: memoryConfig } = useMemoryConfig({
    agentId,
    requestContext,
    queryOptions: { enabled: Boolean(agentId) },
  });
  const observationalMemory = useObservationalMemory({
    agentId,
    threadId,
    resourceId: thread?.resourceId ?? agentId,
    queryOptions: { refetchInterval },
  });
  const messages = useMemoryThreadMessages({ threadId, agentId, queryOptions: { refetchInterval } });

  // New observations landed, e.g. a stream finished: show them without waiting for a poll.
  const refetchAnalysis = useEffectEvent(() => {
    void observationalMemory.refetch();
    void messages.refetch();
  });
  useEffect(() => onObservationsUpdated(refetchAnalysis), [onObservationsUpdated]);

  if (observationalMemory.isPending || messages.isPending) return <MemoryStudioPanelSkeleton />;
  if (observationalMemory.error && !observationalMemory.data) {
    return <MemoryStudioPanelError onRetry={observationalMemory.refetch} />;
  }
  if (messages.error && !messages.data) return <MemoryStudioPanelError onRetry={messages.refetch} />;

  // The same counts the Memory card shows: live stream progress, then the record, then the configuration.
  const liveProgress = streamProgress?.threadId === threadId ? streamProgress : undefined;
  const windowTokens = getObservationWindowTokens({
    record: observationalMemory.data.record,
    liveProgress,
    agentConfig: memoryConfig?.config?.observationalMemory,
  });

  return (
    <MemoryStudioPanelContent
      messages={messages.data.messages}
      omRecords={observationalMemory.data.history ?? []}
      selectedTimestamp={selectedTimestamp}
      onSelectTimestamp={setSelectedTimestamp}
      contextWindow={{
        messageTokens: windowTokens.messageTokens,
        messageThreshold: windowTokens.messageThreshold,
        memoryTokens: windowTokens.observationTokens,
        memoryThreshold: windowTokens.observationThreshold,
      }}
    />
  );
}
