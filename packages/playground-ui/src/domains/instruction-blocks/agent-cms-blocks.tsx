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
import { Icon } from '@/ds/icons/Icon';
import { focusRing } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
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

interface AddBlockButtonProps {
  onAddInline: () => void;
  onPickRef: () => void;
  className?: string;
}

const AddBlockButton = ({ onAddInline, onPickRef, className }: AddBlockButtonProps) => {
  return (
    <div className={cn('group/add flex items-center gap-2 py-0.5', className)}>
      <div className="h-px flex-1 bg-border opacity-0 transition-opacity duration-150 group-hover/add:opacity-100" />
      <DropdownMenu>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label="Add block"
            className={cn(
              'flex size-6 items-center justify-center rounded-full opacity-0 transition-all duration-150 group-hover/add:opacity-100 hover:bg-fill-subtle focus-visible:opacity-100',
              focusRing,
              quietTextHover,
            )}
          >
            <Icon>
              <IconPlusMedium />
            </Icon>
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" className="w-[240px]">
          <DropdownMenu.Item onSelect={onAddInline}>
            <Icon>
              <IconPencilLine />
            </Icon>
            Write inline block
          </DropdownMenu.Item>
          <DropdownMenu.Item onSelect={onPickRef}>
            <Icon>
              <IconFileText />
            </Icon>
            Reference saved prompt block
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      <div className="h-px flex-1 bg-border opacity-0 transition-opacity duration-150 group-hover/add:opacity-100" />
    </div>
  );
};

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
  const [insertIndex, setInsertIndex] = useState<number | null>(null);

  const handleDelete = (index: number) => {
    const newItems = items.filter((_, idx) => idx !== index);
    onChange(newItems);
  };

  const handleAddInlineAt = (index: number) => {
    const newBlock = createInstructionBlock();
    const newItems = [...items];
    newItems.splice(index, 0, newBlock);
    onChange(newItems);
  };

  const handlePickRefAt = (index: number) => {
    setInsertIndex(index);
    setPickerOpen(true);
  };

  const handleAddRef = (blockId: string) => {
    const idx = insertIndex ?? items.length;
    const newBlock = createRefInstructionBlock(blockId);
    const newItems = [...items];
    newItems.splice(idx, 0, newBlock);
    onChange(newItems);
    setInsertIndex(null);
  };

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
    <div className={cn('flex size-full flex-col overflow-y-auto', className)}>
      {items.length > 0 && (
        <div className="h-full overflow-y-auto pr-2 pl-7">
          <ContentBlocks items={items} onChange={onChange} className="flex w-full flex-col">
            {items.map((block, index) => (
              <div key={block.id}>
                {/* Add-block handle between blocks */}
                {!readOnly && index > 0 && (
                  <AddBlockButton
                    onAddInline={() => handleAddInlineAt(index)}
                    onPickRef={() => handlePickRefAt(index)}
                  />
                )}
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
                />
              </div>
            ))}
          </ContentBlocks>
        </div>
      )}

      {!readOnly && (
        <div className="pr-2 pl-7">
          <AddBlockButton
            onAddInline={() => handleAddInlineAt(items.length)}
            onPickRef={() => handlePickRefAt(items.length)}
          />
        </div>
      )}

      {!readOnly && <PromptBlockPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} onSelect={handleAddRef} />}
    </div>
  );
};
