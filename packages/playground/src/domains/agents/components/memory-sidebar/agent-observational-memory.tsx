import { ObservationalMemoryDisabled } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-disabled';
import { ObservationalMemoryError } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-error';
import { ObservationalMemorySkeleton } from '@mastra/playground-ui/domains/agents/chat/memory-sidebar/observational-memory-skeleton';
import { useMemoryWithOMStatus } from '@mastra/react/hooks/memory';
import { ObservationalMemoryOverview } from './observational-memory-overview';

export interface AgentObservationalMemoryProps {
  agentId: string;
  resourceId: string;
  threadId?: string;
}

/** The observational memory section of the Memory card, once the agent's memory status says it is on. */
export function AgentObservationalMemory({ agentId, resourceId, threadId }: AgentObservationalMemoryProps) {
  const {
    data: status,
    isPending,
    error,
    refetch,
  } = useMemoryWithOMStatus({ agentId, resourceId, threadId, queryOptions: { enabled: Boolean(agentId) } });

  if (isPending) return <ObservationalMemorySkeleton />;
  if (error && !status) return <ObservationalMemoryError onRetry={refetch} />;
  if (!status?.observationalMemory?.enabled) return <ObservationalMemoryDisabled />;

  return (
    <ObservationalMemoryOverview
      agentId={agentId}
      resourceId={resourceId}
      threadId={threadId}
      status={status.observationalMemory}
    />
  );
}
