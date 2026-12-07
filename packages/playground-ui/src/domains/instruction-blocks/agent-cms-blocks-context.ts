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
}

export const AgentCMSBlocksContext = createContext<AgentCMSBlocksContextValue | undefined>(undefined);

export function useAgentCMSBlocksContext(): AgentCMSBlocksContextValue {
  const context = useContext(AgentCMSBlocksContext);
  if (!context) throw new Error('AgentCMSBlocks parts must be rendered inside <AgentCMSBlocks>.');
  return context;
}
