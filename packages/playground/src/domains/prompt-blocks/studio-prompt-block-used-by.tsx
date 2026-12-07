import { agentsUsingPromptBlock, PromptBlockEdit } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredAgents } from '@mastra/react/hooks/agents';

/** The editor's Used by section, loading the stored agents. */
export function StudioPromptBlockUsedBy({ blockId }: { blockId: string }) {
  const { data, isPending } = useStoredAgents();

  if (isPending) return <PromptBlockEdit.UsedBySkeleton />;
  // A failed refetch keeps the agents it already has.
  if (!data) return <PromptBlockEdit.UsedByError />;

  return <PromptBlockEdit.UsedBy agents={agentsUsingPromptBlock(data.agents, blockId)} />;
}
