import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import { useAgentCMSBlocksContext } from './agent-cms-blocks-context';
import { BlockActions } from './block-actions';
import { BlockShell } from './block-shell';
import { blockIndex, blockLabel, removeBlock, replaceBlock } from './instruction-block-list';
import type { InlineInstructionBlock, SaveAsPromptBlockFields } from './types';
import { createRefInstructionBlock } from './types';
import { ContentBlock } from '@/ds/components/ContentBlocks';
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { Txt } from '@/ds/components/Txt';
import type { JsonSchema } from '@/utils/json-schema';
import { countLeafRules } from '@/utils/rule-engine';

export interface AgentCMSTextBlockProps {
  block: InlineInstructionBlock;
  placeholder?: string;
  /**
   * Creates a prompt block and resolves with it: offers Save as prompt block, which puts a reference to the new
   * prompt in the block's place. Leave it out where a shared prompt would be premature, like a first draft. Read-only
   * blocks don't offer it.
   */
  onCreatePromptBlock?: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
}

// An empty schema still highlights {{name}} variables when the host declares none.
const ANY_VARIABLES: JsonSchema = { type: 'object', properties: {} };

/** A block of instructions written in place. */
export function AgentCMSTextBlock({ block, placeholder, onCreatePromptBlock }: AgentCMSTextBlockProps) {
  const { items, onChange, schema, readOnly, addedId, replaceLatest } = useAgentCMSBlocksContext();
  const index = blockIndex(items, block.id);
  const label = blockLabel(index);
  const create = readOnly ? undefined : onCreatePromptBlock;

  const change = (next: InlineInstructionBlock) => onChange(replaceBlock(items, block.id, next));

  // The new prompt block takes the block's text and rules, and a reference to it takes its place in the list as it is
  // once created, so what the host changed meanwhile stands.
  const saveAsPromptBlock =
    create &&
    (async ({ name, description }: SaveAsPromptBlockFields) => {
      const created = await create({ name, description, content: block.content, rules: block.rules });
      replaceLatest(block.id, createRefInstructionBlock(created.id));
    });

  return (
    <ContentBlock index={index} draggableId={block.id} className="group/block mb-2">
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <BlockShell
          label={label}
          dragHandleProps={dragHandleProps}
          readOnly={readOnly}
          actions={
            <BlockActions
              // Remounts when saving is turned off, so a Save dialog it had open doesn't come back with it.
              key={saveAsPromptBlock ? 'can-save' : 'no-save'}
              label={label}
              block={block}
              schema={schema}
              onRulesChange={rules => change({ ...block, rules })}
              onSaveAsPromptBlock={saveAsPromptBlock}
              onDelete={readOnly ? undefined : () => onChange(removeBlock(items, block.id))}
            />
          }
        >
          {countLeafRules(block.rules) > 0 && (
            <Txt as="p" variant="meta" tone="muted" className="mb-1">
              Only when its conditions match
            </Txt>
          )}
          <MarkdownEditor
            // The editor keeps the label it mounted with, so a block that moves needs a fresh one.
            key={label}
            variant="inline"
            minLines={1}
            aria-label={label}
            value={block.content}
            onChange={content => change({ ...block, content })}
            placeholder={placeholder}
            variables={schema ?? ANY_VARIABLES}
            autoFocus={block.id === addedId}
            editable={!readOnly}
          />
        </BlockShell>
      )}
    </ContentBlock>
  );
}
