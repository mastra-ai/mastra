import { useMemo, useRef } from 'react';
import type { Resolver, UseFormReturn } from 'react-hook-form';
import { useForm } from 'react-hook-form';

import type { ScorerFormValues } from './utils/form-validation';

const scorerFormResolver: Resolver<ScorerFormValues> = async values => {
  const errors: Record<string, { type: string; message: string }> = {};

  if (!values.name || values.name.trim() === '') {
    errors.name = { type: 'required', message: 'Name is required' };
  } else if (values.name.length > 100) {
    errors.name = { type: 'maxLength', message: 'Name must be 100 characters or less' };
  }

  if (values.description && values.description.length > 500) {
    errors.description = { type: 'maxLength', message: 'Description must be 500 characters or less' };
  }

  if (!values.model?.provider || values.model.provider.trim() === '') {
    errors['model.provider'] = { type: 'required', message: 'Provider is required' };
  }

  if (!values.model?.name || values.model.name.trim() === '') {
    errors['model.name'] = { type: 'required', message: 'Model is required' };
  }

  if (!values.instructions || values.instructions.trim() === '') {
    errors.instructions = { type: 'required', message: 'Instructions are required' };
  }

  return {
    values: Object.keys(errors).length === 0 ? values : {},
    errors: Object.keys(errors).length > 0 ? errors : {},
  };
};

export interface UseScorerEditFormOptions {
  initialValues?: Partial<ScorerFormValues>;
  /**
   * The judge model to preselect when `initialValues` has none. It usually arrives after the form mounts, so it fills
   * the model in then, unless it was already picked.
   */
  defaultModel?: ScorerFormValues['model'];
}

export function useScorerEditForm(options: UseScorerEditFormOptions = {}) {
  const { initialValues, defaultModel } = options;

  const defaultValues: ScorerFormValues = {
    name: initialValues?.name ?? '',
    description: initialValues?.description ?? '',
    type: initialValues?.type ?? 'llm-judge',
    model: initialValues?.model ?? { provider: '', name: '' },
    instructions: initialValues?.instructions ?? '',
    scoreRange: initialValues?.scoreRange ?? { min: 0, max: 1 },
    defaultSampling: initialValues?.defaultSampling,
  };

  // Applied as `values` with dirty fields kept, so whatever was typed before it arrived stays. The model is one choice:
  // once a provider or model was picked, the default fills in neither (a cleared model isn't dirty, it equals '').
  const formRef = useRef<UseFormReturn<ScorerFormValues> | null>(null);
  const defaultModelProvider = initialValues?.model ? undefined : defaultModel?.provider;
  const defaultModelName = initialValues?.model ? undefined : defaultModel?.name;
  const values = useMemo(() => {
    if (!defaultModelProvider || !defaultModelName) return undefined;
    const form = formRef.current;
    if (form?.getFieldState('model.provider').isDirty || form?.getFieldState('model.name').isDirty) return undefined;
    return { ...defaultValues, model: { provider: defaultModelProvider, name: defaultModelName } };
    // Only a new default model refills the form; `defaultValues` is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultModelProvider, defaultModelName]);

  const form = useForm<ScorerFormValues>({
    resolver: scorerFormResolver,
    defaultValues,
    values,
    resetOptions: { keepDirtyValues: true },
  });
  formRef.current = form;

  return { form };
}
