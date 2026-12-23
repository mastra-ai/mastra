import { AgentMemoryConfig } from '@mastra/playground-ui/domains/agents/config/agent-memory-config';
import { AgentMemoryConfigEmpty } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-empty';
import { AgentMemoryConfigError } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-error';
import { AgentMemoryConfigSkeleton } from '@mastra/playground-ui/domains/agents/config/agent-memory-config-skeleton';
import { useEntityRequestContext } from '@mastra/playground-ui/domains/request-context/hooks/use-entity-request-context';
import { useMemoryConfig } from '@mastra/react/hooks/memory';

function LoadedAgentMemorySettings({ agentId }: { agentId: string }) {
  const [requestContext] = useEntityRequestContext('agent', agentId);
  const { data, isPending, error, refetch } = useMemoryConfig({ agentId, requestContext });

  if (isPending) return <AgentMemoryConfigSkeleton />;
  // A failed refresh keeps the settings it already has.
  if (error && !data) return <AgentMemoryConfigError onRetry={() => refetch()} />;
  if (!data?.config) return <AgentMemoryConfigEmpty />;
  return <AgentMemoryConfig config={data.config} />;
}

/** The agent's memory settings, loaded with the request context set for the agent. */
export function AgentMemorySettings({ agentId }: { agentId: string }) {
  if (!agentId) return <AgentMemoryConfigEmpty />;
  return <LoadedAgentMemorySettings agentId={agentId} />;
}
