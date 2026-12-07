import { AgentCMSBlocks } from '@mastra/playground-ui/domains/instruction-blocks';
import type { AgentCMSBlocksProps } from '@mastra/playground-ui/domains/instruction-blocks';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { PromptBlockPicker } from './prompt-block-picker';
import { PromptBlockRef } from './prompt-block-ref';

export type StudioAgentCMSBlocksProps = Omit<
  AgentCMSBlocksProps,
  'refBlockSlot' | 'promptBlockPickerSlot' | 'onCreatePromptBlock'
>;

/** An agent's instruction blocks, with shared prompts loaded, picked and saved through the stored prompt block API. */
export function StudioAgentCMSBlocks(props: StudioAgentCMSBlocksProps) {
  const { createStoredPromptBlock } = useStoredPromptBlockMutations();

  return (
    <AgentCMSBlocks
      {...props}
      refBlockSlot={<PromptBlockRef />}
      promptBlockPickerSlot={<PromptBlockPicker />}
      onCreatePromptBlock={createStoredPromptBlock.mutateAsync}
    />
  );
}
