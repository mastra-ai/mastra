import { useState } from 'react';
import { AgentCMSBlock } from './agent-cms-block';
import { PromptBlockPickerDialog } from './prompt-block-picker-dialog';
import type { InstructionBlock } from './types';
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
   * Offers Save as prompt block on each block. Turn it off where a shared block would be premature, like a first draft.
   * Set it once per page: turning it off mid-save leaves the new prompt block unlinked from the inline one.
   */
  canSaveAsPromptBlock?: boolean;
}

/** Adds a block at the end. Blocks move by dragging, so one place to add them is enough. */
const AddBlockMenu = ({ onAddText, onAddPrompt }: { onAddText: () => void; onAddPrompt: () => void }) => (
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
      <DropdownMenu.Item onSelect={onAddPrompt}>
        <IconFileText />
        Shared prompt
      </DropdownMenu.Item>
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
  canSaveAsPromptBlock = true,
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

  // Called from InlineBlockContent after it creates a prompt block and gets back the promptBlockId
  const handleConvertToRef = (sourceBlockId: string, promptBlockId: string) => {
    const refBlock = createRefInstructionBlock(promptBlockId);
    const newItems = items.map(item => (item.id === sourceBlockId ? refBlock : item));
    onChange(newItems);
  };

  return (
    <div className={cn('flex flex-col', className)}>
      {items.length > 0 && (
        <div className="pr-2 pl-8">
          <ContentBlocks items={items} onChange={onChange} className="flex w-full flex-col">
            {items.map((block, index) => (
              <div key={block.id} className="py-0.5">
                <AgentCMSBlock
                  index={index}
                  block={block}
                  onBlockChange={updatedBlock => handleBlockChange(index, updatedBlock)}
                  onDelete={readOnly ? undefined : handleDelete}
                  onDereference={readOnly ? undefined : handleDereference}
                  onConvertToRef={readOnly || !canSaveAsPromptBlock ? undefined : handleConvertToRef}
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
          <AddBlockMenu onAddText={handleAddText} onAddPrompt={() => setPickerOpen(true)} />
        </div>
      )}

      {!readOnly && <PromptBlockPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} onSelect={handleAddRef} />}
    </div>
  );
};
