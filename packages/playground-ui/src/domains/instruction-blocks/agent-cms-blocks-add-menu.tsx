import type { ReactNode } from 'react';
import { useState } from 'react';
import { useAgentCMSBlocksContext } from './agent-cms-blocks-context';
import { PromptBlockPickerContext } from './prompt-block-picker-context';
import { createRefInstructionBlock } from './types';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconPencilLine } from '@/ds/icons/central/IconPencilLine';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export interface AgentCMSBlocksAddMenuProps {
  /**
   * The prompt block picker: the host's component that loads prompt blocks and renders `AgentCMSBlocks.Picker` or
   * its skeleton or error. It stays mounted, so it loads before it opens, and mounts afresh with each opening, so
   * any page or search it keeps starts over. Leave it out to not offer shared prompts.
   */
  picker?: ReactNode;
}

/**
 * Adds a block at the end, and renders nothing when the blocks are read-only. Blocks move by dragging, so one place
 * to add them is enough.
 */
export function AgentCMSBlocksAddMenu({ picker }: AgentCMSBlocksAddMenuProps) {
  const { addText, readOnly, appendLatest } = useAgentCMSBlocksContext();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [opening, setOpening] = useState(0);

  if (readOnly) return null;

  const openPicker = () => {
    setOpening(count => count + 1);
    setPickerOpen(true);
  };

  // A block created from the picker arrives after an await, so it goes onto the list as the host has it then.
  const addRef = (promptBlockId: string) => appendLatest(createRefInstructionBlock(promptBlockId));

  return (
    <>
      <DropdownMenu>
        <DropdownMenu.Trigger variant="ghost" size="sm" className="self-start">
          <IconPlusMedium />
          Add block
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start">
          <DropdownMenu.Item onSelect={addText}>
            <IconPencilLine />
            Text
          </DropdownMenu.Item>
          {picker && (
            <DropdownMenu.Item onSelect={openPicker}>
              <IconFileText />
              Shared block
            </DropdownMenu.Item>
          )}
        </DropdownMenu.Content>
      </DropdownMenu>
      {picker && (
        <PromptBlockPickerContext.Provider
          key={opening}
          value={{ open: pickerOpen, onOpenChange: setPickerOpen, onSelect: addRef }}
        >
          {picker}
        </PromptBlockPickerContext.Provider>
      )}
    </>
  );
}
