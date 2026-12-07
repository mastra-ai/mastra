import { createContext, useContext } from 'react';
import type { InstructionBlock, RefInstructionBlock } from './types';
import type { JsonSchema } from '@/utils/json-schema';

/** The reference to a shared prompt that `AgentCMSBlocks` is drawing, and what may be done to it. */
export interface AgentCMSRefBlockContextValue {
  index: number;
  block: RefInstructionBlock;
  onBlockChange?: (block: InstructionBlock) => void;
  onDelete?: (index: number) => void;
  onDereference?: (index: number, content: string) => void;
  className?: string;
  schema?: JsonSchema;
  readOnly: boolean;
}

export const AgentCMSRefBlockContext = createContext<AgentCMSRefBlockContextValue | undefined>(undefined);

/** The reference being drawn. The host's `refBlockSlot` reads it to know which prompt block to load. */
export function useAgentCMSRefBlockContext(): AgentCMSRefBlockContextValue {
  const context = useContext(AgentCMSRefBlockContext);
  if (!context) throw new Error('AgentCMSRefBlock parts must be rendered in the refBlockSlot of <AgentCMSBlocks>.');
  return context;
}
