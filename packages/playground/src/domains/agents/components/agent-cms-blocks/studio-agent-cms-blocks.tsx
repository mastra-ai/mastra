import { AgentCMSBlocks, AgentCMSBlocksLayout } from '@mastra/playground-ui/domains/instruction-blocks';
import type { AgentCMSBlocksProps } from '@mastra/playground-ui/domains/instruction-blocks';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { PromptBlockPicker } from './prompt-block-picker';
import { PromptBlockRef } from './prompt-block-ref';

export type StudioAgentCMSBlocksProps = Omit<AgentCMSBlocksProps, 'children'>;

/** An agent's instruction blocks, with shared prompts loaded, picked and saved through the stored prompt block API. */
export function StudioAgentCMSBlocks({ items, onChange, schema, readOnly = false }: StudioAgentCMSBlocksProps) {
  const { createStoredPromptBlock } = useStoredPromptBlockMutations();

  return (
    <AgentCMSBlocks items={items} onChange={onChange} schema={schema} readOnly={readOnly}>
      <AgentCMSBlocksLayout
        list={
          <AgentCMSBlocks.List>
            {items.map(block =>
              block.type === 'prompt_block_ref' ? (
                <PromptBlockRef key={block.id} block={block} />
              ) : (
                <AgentCMSBlocks.Text
                  key={block.id}
                  block={block}
                  placeholder="Enter content"
                  onCreatePromptBlock={createStoredPromptBlock.mutateAsync}
                />
              ),
            )}
          </AgentCMSBlocks.List>
        }
        addMenu={!readOnly && <AgentCMSBlocks.AddMenu picker={<PromptBlockPicker />} />}
      />
    </AgentCMSBlocks>
  );
}
