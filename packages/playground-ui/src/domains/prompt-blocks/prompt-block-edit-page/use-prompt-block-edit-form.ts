import type { Resolver } from 'react-hook-form';
import { useForm } from 'react-hook-form';

import type { PromptBlockFormValues } from './utils/form-validation';

const promptBlockFormResolver: Resolver<PromptBlockFormValues> = async values => {
  const errors: Record<string, { type: string; message: string }> = {};

  if (!values.name || values.name.trim() === '') {
    errors.name = { type: 'required', message: 'Name is required' };
  } else if (values.name.length > 100) {
    errors.name = { type: 'maxLength', message: 'Name must be 100 characters or less' };
  }

  if (values.description && values.description.length > 500) {
    errors.description = { type: 'maxLength', message: 'Description must be 500 characters or less' };
  }

  if (!values.content || values.content.trim() === '') {
    errors.content = { type: 'required', message: 'Content is required' };
  }

  return {
    values: Object.keys(errors).length === 0 ? values : {},
    errors: Object.keys(errors).length > 0 ? errors : {},
  };
};

const EMPTY_FORM: PromptBlockFormValues = { name: '', description: '', content: '' };

export interface UsePromptBlockEditFormOptions {
  /**
   * The block's values as the host has them now. When they change, the fields the person hasn't touched take them,
   * and the ones they changed stay as typed. Leave them out to start an empty form.
   */
  values?: PromptBlockFormValues;
}

export function usePromptBlockEditForm({ values }: UsePromptBlockEditFormOptions = {}) {
  const form = useForm<PromptBlockFormValues>({
    resolver: promptBlockFormResolver,
    defaultValues: values ?? EMPTY_FORM,
    values,
    // `keepDirty` too: a reset that keeps the dirty values would otherwise count the form as unchanged.
    resetOptions: { keepDirtyValues: true, keepDirty: true },
  });

  return { form };
}
