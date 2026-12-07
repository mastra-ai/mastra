import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { AgentCMSBlock } from './agent-cms-block';
import type { AgentCMSRefBlockSlotProps } from './ref-block-slot-props';
import type { InlineInstructionBlock, InstructionBlock, SaveAsPromptBlockFields } from './types';
import { createInstructionBlock, createRefInstructionBlock } from './types';
import { ContentBlocks } from '@/ds/components/ContentBlocks';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconPencilLine } from '@/ds/icons/central/IconPencilLine';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { cn } from '@/utils/cn';
import type { JsonSchema } from '@/utils/json-schema';

export interface AgentCMSBlocksProps {
  items: Array<InstructionBlock>;
  onChange: (items: Array<InstructionBlock>) => void;
  className?: string;
  placeholder?: string;
  schema?: JsonSchema;
  readOnly?: boolean;
  /**
   * Draws each reference to a shared prompt: the host loads the prompt and picks `AgentCMSRefBlock` or its
   * skeleton, error or missing state.
   */
  renderRefBlock: (ref: AgentCMSRefBlockSlotProps) => ReactNode;
  /**
   * The host's prompt block picker, e.g. `PromptBlockPickerDialog` over the published prompt blocks. It stays
   * mounted, so the host can load the prompt blocks before it opens. Leave it out to not offer shared prompts.
   */
  renderPromptBlockPicker?: (picker: PromptBlockPickerSlotProps) => ReactNode;
  /**
   * Creates a prompt block and resolves with it: offers Save as prompt block on each text block. Leave it out where
   * a shared block would be premature, like a first draft. Set it once per page: leaving it out mid-save drops the
   * dialog while the prompt block is still being made.
   */
  onCreatePromptBlock?: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
}

/** What `AgentCMSBlocks` hands the host's prompt block picker. */
export interface PromptBlockPickerSlotProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Adds a reference to the picked prompt block at the end. */
  onSelect: (promptBlockId: string) => void;
}

/** Adds a block at the end. Blocks move by dragging, so one place to add them is enough. */
const AddBlockMenu = ({ onAddText, onAddPrompt }: { onAddText: () => void; onAddPrompt?: () => void }) => (
  <DropdownMenu>
    <DropdownMenu.Trigger variant="ghost" size="sm" className="self-start">
      <IconPlusMedium />
      Add block
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="start">
      <DropdownMenu.Item onSelect={onAddText}>
        <IconPencilLine />
        Text
      </DropdownMenu.Item>
      {onAddPrompt && (
        <DropdownMenu.Item onSelect={onAddPrompt}>
          <IconFileText />
          Shared prompt
        </DropdownMenu.Item>
      )}
    </DropdownMenu.Content>
  </DropdownMenu>
);

export const AgentCMSBlocks = ({
  items,
  onChange,
  className,
  placeholder,
  schema,
  readOnly = false,
  renderRefBlock,
  renderPromptBlockPicker,
  onCreatePromptBlock,
}: AgentCMSBlocksProps) => {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [addedId, setAddedId] = useState<string>();

  const handleDelete = (index: number) => {
    const newItems = items.filter((_, idx) => idx !== index);
    onChange(newItems);
  };

  const handleAddText = () => {
    const added = createInstructionBlock();
    setAddedId(added.id);
    onChange([...items, added]);
  };

  const handleAddRef = (blockId: string) => onChange([...items, createRefInstructionBlock(blockId)]);

  const handleBlockChange = (index: number, updatedBlock: InstructionBlock) => {
    const newItems = items.map((item, idx) => (idx === index ? updatedBlock : item));
    onChange(newItems);
  };

  // Replace a ref block with an inline block containing the current content
  // Per-usage display conditions carry over to the inline block
  const handleDereference = (index: number, content: string) => {
    const newItems = items.map((item, idx) => (idx === index ? createInstructionBlock(content, item.rules) : item));
    onChange(newItems);
  };

  // The new prompt block takes the text block's text and rules, and a reference to it takes its place.
  const saveAsPromptBlock = async (source: InlineInstructionBlock, { name, description }: SaveAsPromptBlockFields) => {
    if (!onCreatePromptBlock) return;
    const created = await onCreatePromptBlock({ name, description, content: source.content, rules: source.rules });
    onChange(items.map(item => (item.id === source.id ? createRefInstructionBlock(created.id) : item)));
  };

  const canAddPrompt = !readOnly && renderPromptBlockPicker !== undefined;

  return (
    <div className={cn('flex flex-col', className)}>
      {items.length > 0 && (
        <div className="pr-2 pl-8">
          <ContentBlocks items={items} onChange={onChange} className="w-full">
            {items.map((block, index) => (
              <div key={block.id}>
                <AgentCMSBlock
                  index={index}
                  block={block}
                  onBlockChange={updatedBlock => handleBlockChange(index, updatedBlock)}
                  onDelete={readOnly ? undefined : handleDelete}
                  onDereference={readOnly ? undefined : handleDereference}
                  onSaveAsPromptBlock={readOnly || !onCreatePromptBlock ? undefined : saveAsPromptBlock}
                  renderRefBlock={renderRefBlock}
                  placeholder={placeholder}
                  schema={schema}
                  readOnly={readOnly}
                  autoFocus={block.id === addedId}
                />
              </div>
            ))}
          </ContentBlocks>
        </div>
      )}

      {!readOnly && (
        <div className="flex pr-2 pl-8">
          <AddBlockMenu onAddText={handleAddText} onAddPrompt={canAddPrompt ? () => setPickerOpen(true) : undefined} />
        </div>
      )}

      {canAddPrompt &&
        renderPromptBlockPicker({ open: pickerOpen, onOpenChange: setPickerOpen, onSelect: handleAddRef })}
    </div>
  );
};
