import { createContext, useContext } from 'react';
import type { InstructionBlock } from './types';
import type { JsonSchema } from '@/utils/json-schema';

export interface AgentCMSBlocksContextValue {
  /** Every block, in order: each part finds its place in it and writes its change back through `onChange`. */
  items: Array<InstructionBlock>;
  onChange: (items: Array<InstructionBlock>) => void;
  schema?: JsonSchema;
  readOnly: boolean;
  /** The text block just added from the menu, which takes the caret. */
  addedId?: string;
  /** Adds an empty text block at the end. */
  addText: () => void;
  /**
   * Puts `next` in a block's place in the list as the host has it now, for a change that lands after an await. Does
   * nothing once the block is gone, so the host's own changes in the meantime stand.
   */
  replaceLatest: (blockId: string, next: InstructionBlock) => void;
  /** Adds `block` at the end of the list as the host has it now, for a block that lands after an await. */
  appendLatest: (block: InstructionBlock) => void;
}

export const AgentCMSBlocksContext = createContext<AgentCMSBlocksContextValue | undefined>(undefined);

export function useAgentCMSBlocksContext(): AgentCMSBlocksContextValue {
  const context = useContext(AgentCMSBlocksContext);
  if (!context) throw new Error('AgentCMSBlocks parts must be rendered inside <AgentCMSBlocks>.');
  return context;
}
