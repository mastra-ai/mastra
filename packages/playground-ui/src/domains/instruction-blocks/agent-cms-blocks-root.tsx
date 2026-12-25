import type { ReactNode } from 'react';
import { useRef, useState } from 'react';
import { AgentCMSBlocksContext } from './agent-cms-blocks-context';
import { blockIndex, replaceBlock } from './instruction-block-list';
import type { InstructionBlock } from './types';
import { createInstructionBlock } from './types';
import { useIsomorphicLayoutEffect } from '@/hooks/use-isomorphic-layout-effect';
import type { JsonSchema } from '@/utils/json-schema';

export interface AgentCMSBlocksProps {
  items: Array<InstructionBlock>;
  onChange: (items: Array<InstructionBlock>) => void;
  /** The agent's request context variables: the text highlights them and display conditions test them. */
  schema?: JsonSchema;
  /** Shows the blocks without letting anything change them: every part reads it, so the host composes them as usual. */
  readOnly?: boolean;
  /** The parts: usually an `AgentCMSBlocksLayout` holding the list and the add menu. */
  children: ReactNode;
}

/** An agent's instruction blocks. It renders no markup: its parts draw the blocks and change the list. */
export function AgentCMSBlocksRoot({ items, onChange, schema, readOnly = false, children }: AgentCMSBlocksProps) {
  const [addedId, setAddedId] = useState<string>();
  // The list as the host has it now, for changes that land after an await: theirs is the list they started from.
  const latest = useRef({ items, onChange, readOnly });
  useIsomorphicLayoutEffect(() => {
    latest.current = { items, onChange, readOnly };
  });

  const addText = () => {
    const added = createInstructionBlock();
    setAddedId(added.id);
    onChange([...items, added]);
  };

  const replaceLatest = (blockId: string, next: InstructionBlock) => {
    const current = latest.current;
    // Blocks that became read-only meanwhile, or a block the host removed, are left as they are.
    if (current.readOnly || blockIndex(current.items, blockId) === -1) return;
    current.onChange(replaceBlock(current.items, blockId, next));
  };

  const appendLatest = (block: InstructionBlock) => {
    const current = latest.current;
    if (current.readOnly) return;
    current.onChange([...current.items, block]);
  };

  return (
    <AgentCMSBlocksContext.Provider
      value={{ items, onChange, schema, readOnly, addedId, addText, replaceLatest, appendLatest }}
    >
      {children}
    </AgentCMSBlocksContext.Provider>
  );
}
