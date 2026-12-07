import type { ReactNode } from 'react';
import { useState } from 'react';
import { AgentCMSBlocksContext } from './agent-cms-blocks-context';
import type { InstructionBlock } from './types';
import { createInstructionBlock } from './types';
import type { JsonSchema } from '@/utils/json-schema';

export interface AgentCMSBlocksProps {
  items: Array<InstructionBlock>;
  onChange: (items: Array<InstructionBlock>) => void;
  /** The agent's request context variables: the text highlights them and display conditions test them. */
  schema?: JsonSchema;
  /** Shows the blocks without letting anything change them. Leave the add menu out too. */
  readOnly?: boolean;
  /** The parts: usually an `AgentCMSBlocksLayout` holding the list and the add menu. */
  children: ReactNode;
}

/** An agent's instruction blocks. It renders no markup: its parts draw the blocks and change the list. */
export function AgentCMSBlocksRoot({ items, onChange, schema, readOnly = false, children }: AgentCMSBlocksProps) {
  const [addedId, setAddedId] = useState<string>();

  const addText = () => {
    const added = createInstructionBlock();
    setAddedId(added.id);
    onChange([...items, added]);
  };

  return (
    <AgentCMSBlocksContext.Provider value={{ items, onChange, schema, readOnly, addedId, addText }}>
      {children}
    </AgentCMSBlocksContext.Provider>
  );
}
