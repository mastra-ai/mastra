import type { ReactNode } from 'react';
import { PromptBlockEditContext } from './prompt-block-edit-context';
import { promptBlockFormValues } from './prompt-block-form-values';
import type { PromptBlockEditSource } from './prompt-block-form-values';
import { usePromptBlockEditForm } from './use-prompt-block-edit-form';

export interface PromptBlockEditProps {
  /**
   * The block or the version to edit, as the host loaded it. It fills the form once: key the root by block and
   * version so another one starts afresh, while a refetch of the same one keeps what the person typed. Leave it
   * out to create a block.
   */
  source?: PromptBlockEditSource;
  /** The parts editing the form: usually a `PromptBlockEditLayout`. */
  children: ReactNode;
}

/** A prompt block's form. It renders no markup: its parts edit the form, and its actions send it. */
export function PromptBlockEditRoot({ source, children }: PromptBlockEditProps) {
  const { form } = usePromptBlockEditForm({ initialValues: source && promptBlockFormValues(source) });

  return <PromptBlockEditContext.Provider value={{ form }}>{children}</PromptBlockEditContext.Provider>;
}
