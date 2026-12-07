import { createContext, useContext } from 'react';

/** The prompt block picker's state, owned by `AgentCMSBlocks`. */
export interface PromptBlockPickerContextValue {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Adds a reference to the picked prompt block at the end. */
  onSelect: (promptBlockId: string) => void;
}

export const PromptBlockPickerContext = createContext<PromptBlockPickerContextValue | undefined>(undefined);

/** The picker's state, for the parts the host renders in the `promptBlockPickerSlot` of `AgentCMSBlocks`. */
export function usePromptBlockPickerContext(): PromptBlockPickerContextValue {
  const context = useContext(PromptBlockPickerContext);
  if (!context) {
    throw new Error('PromptBlockPickerDialog parts must be rendered in the promptBlockPickerSlot of <AgentCMSBlocks>.');
  }
  return context;
}
