import { Navigate } from 'react-router';
import { AgentBuilderBootFrame } from '@/domains/agent-builder/components/agent-builder-page-skeleton';
import { useAgentBuilderInternalRedirect } from '@/domains/agent-builder/hooks/use-agent-builder-internal-redirect';

export const AgentBuilderRoot = () => {
  const { isLoading, hasAgents } = useAgentBuilderInternalRedirect();

  if (isLoading) {
    return <AgentBuilderBootFrame />;
  }

  if (hasAgents) {
    return <Navigate to="/agent-builder/agents" />;
  }

  return <Navigate to="/agent-builder/agents/create" />;
};
