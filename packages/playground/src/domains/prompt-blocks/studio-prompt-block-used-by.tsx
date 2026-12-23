import { agentsUsingPromptBlock, PromptBlockEdit } from '@mastra/playground-ui/domains/prompt-blocks';
import { useAllStoredAgents } from '@mastra/react/hooks/agents';

/** The editor's Used by section, loading every stored agent before saying which ones use the block. */
export function StudioPromptBlockUsedBy({ blockId }: { blockId: string }) {
  const { data: agents, isPending } = useAllStoredAgents();

  if (isPending) return <PromptBlockEdit.UsedBySkeleton />;
  // A failed refetch keeps the agents it already has.
  if (!agents) return <PromptBlockEdit.UsedByError />;

  return <PromptBlockEdit.UsedBy agents={agentsUsingPromptBlock(agents, blockId)} />;
}
