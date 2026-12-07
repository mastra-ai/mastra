import { AgentCMSBlocks } from '@mastra/playground-ui/domains/instruction-blocks';
import type { RefInstructionBlock } from '@mastra/playground-ui/domains/instruction-blocks';
import { agentsUsingPromptBlock } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredAgents } from '@mastra/react/hooks/agents';
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { is404NotFoundError } from '@mastra/react/hooks/query';

/** A reference to a shared prompt: loads the prompt and who uses it, and saves edits to it. */
export function PromptBlockRef({ block }: { block: RefInstructionBlock }) {
  const { data: promptBlock, isPending, error } = useStoredPromptBlock({ blockId: block.promptBlockId });
  const { data: agents } = useStoredAgents();
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: block.promptBlockId });

  if (isPending) return <AgentCMSBlocks.RefSkeleton block={block} />;
  // A failed refetch keeps the prompt it already has; the server answers a missing prompt with a 404.
  if (!promptBlock && error && !is404NotFoundError(error)) return <AgentCMSBlocks.RefError block={block} />;
  if (!promptBlock) return <AgentCMSBlocks.RefMissing block={block} />;

  return (
    <AgentCMSBlocks.Ref
      block={block}
      promptBlock={promptBlock}
      // "Used by" is extra: until the agents load, or if they fail to, the menu leaves it out.
      usedBy={agents ? agentsUsingPromptBlock(agents.agents, block.promptBlockId) : undefined}
      onSaveContent={content => updateStoredPromptBlock.mutate({ content })}
    />
  );
}
