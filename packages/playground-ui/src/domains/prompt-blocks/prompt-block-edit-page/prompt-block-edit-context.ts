import { createContext, useContext } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import type { PromptBlockFormValues } from './utils/form-validation';

export interface PromptBlockEditContextValue {
  /** The form the parts edit, filled from the block or the version the host opened, and refreshed when it refetches it. */
  form: UseFormReturn<PromptBlockFormValues>;
}

export const PromptBlockEditContext = createContext<PromptBlockEditContextValue | undefined>(undefined);

export function usePromptBlockEditContext(): PromptBlockEditContextValue {
  const context = useContext(PromptBlockEditContext);
  if (!context) throw new Error('PromptBlockEdit parts must be rendered inside <PromptBlockEdit>.');
  return context;
}
