import type { UseFormReturn } from 'react-hook-form';
import type { PromptBlockFormValues } from './utils/form-validation';
import { toast } from '@/utils/toast';

/** Checks the form and shows what is missing. Resolves whether it can be sent. */
export async function validatePromptBlockForm(form: UseFormReturn<PromptBlockFormValues>): Promise<boolean> {
  const isValid = await form.trigger();
  if (!isValid) toast.error('Please fill in all required fields');
  return isValid;
}
