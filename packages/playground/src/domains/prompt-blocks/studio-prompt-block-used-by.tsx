import {
  agentsUsingPromptBlock,
  PromptBlockUsedBy,
  PromptBlockUsedByError,
  PromptBlockUsedBySkeleton,
} from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredAgents } from '@mastra/react/hooks/agents';

/** The agents that use a prompt block, loading the stored agents. */
export function StudioPromptBlockUsedBy({ blockId }: { blockId: string }) {
  const { data, isPending } = useStoredAgents();

  if (isPending) return <PromptBlockUsedBySkeleton />;
  // A failed refetch keeps the agents it already has.
  if (!data) return <PromptBlockUsedByError />;

  return <PromptBlockUsedBy agents={agentsUsingPromptBlock(data.agents, blockId)} />;
}
