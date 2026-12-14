import { createContext, useContext } from 'react';

/** The prompt block picker's state, owned by `AgentCMSBlocks.AddMenu`. */
export interface PromptBlockPickerContextValue {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Adds a reference to the picked prompt block at the end. */
  onSelect: (promptBlockId: string) => void;
}

export const PromptBlockPickerContext = createContext<PromptBlockPickerContextValue | undefined>(undefined);

export function usePromptBlockPickerContext(): PromptBlockPickerContextValue {
  const context = useContext(PromptBlockPickerContext);
  if (!context) {
    throw new Error('AgentCMSBlocks picker parts must be rendered in the picker of <AgentCMSBlocks.AddMenu>.');
  }
  return context;
}
