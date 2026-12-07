import {
  AgentCMSRefBlock,
  AgentCMSRefBlockError,
  AgentCMSRefBlockMissing,
  AgentCMSRefBlockSkeleton,
} from '@mastra/playground-ui/domains/instruction-blocks';
import type { AgentCMSRefBlockSlotProps } from '@mastra/playground-ui/domains/instruction-blocks';
import { agentsUsingPromptBlock } from '@mastra/playground-ui/domains/prompt-blocks';
import { useStoredAgents } from '@mastra/react/hooks/agents';
import { useStoredPromptBlock, useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { is404NotFoundError } from '@mastra/react/hooks/query';

/** A reference to a shared prompt: loads the prompt and who uses it, and saves edits to it. */
export function PromptBlockRef(ref: AgentCMSRefBlockSlotProps) {
  const promptBlockId = ref.block.promptBlockId;
  const { data: promptBlock, isPending, error } = useStoredPromptBlock({ blockId: promptBlockId });
  const { data: agents } = useStoredAgents();
  const { updateStoredPromptBlock } = useStoredPromptBlockMutations({ blockId: promptBlockId });
  const frame = { index: ref.index, block: ref.block, className: ref.className, readOnly: ref.readOnly };

  if (isPending) return <AgentCMSRefBlockSkeleton {...frame} />;
  // A failed refetch keeps the prompt it already has; the server answers a missing prompt with a 404.
  if (!promptBlock && error && !is404NotFoundError(error)) return <AgentCMSRefBlockError {...frame} />;
  if (!promptBlock) return <AgentCMSRefBlockMissing {...frame} />;

  return (
    <AgentCMSRefBlock
      // Its editor starts from the prompt's text, so another prompt starts afresh.
      key={promptBlockId}
      {...ref}
      promptBlock={promptBlock}
      // "Used by" is extra: until the agents load, or if they fail to, the menu leaves it out.
      usedBy={agents ? agentsUsingPromptBlock(agents.agents, promptBlockId) : undefined}
      onSaveContent={content => updateStoredPromptBlock.mutate({ content })}
    />
  );
}
