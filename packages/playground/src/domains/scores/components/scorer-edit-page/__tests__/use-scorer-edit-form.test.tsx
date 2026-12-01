import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useScorerEditForm } from '../use-scorer-edit-form';
import type { UseScorerEditFormOptions } from '../use-scorer-edit-form';

const gatewayModel = { provider: 'mastra', name: 'openai/gpt-5-mini' };

// The default model arrives after the form mounts, once the providers load.
const renderForm = (initialProps: UseScorerEditFormOptions) =>
  renderHook((options: UseScorerEditFormOptions) => useScorerEditForm(options), { initialProps });

describe('useScorerEditForm', () => {
  it('fills the default model in once it arrives, keeping what was typed meanwhile', () => {
    const { result, rerender } = renderForm({});
    act(() => result.current.form.setValue('name', 'Tone', { shouldDirty: true }));

    rerender({ defaultModel: gatewayModel });

    expect(result.current.form.getValues('model')).toEqual(gatewayModel);
    expect(result.current.form.getValues('name')).toBe('Tone');
  });

  it('keeps a model picked before the default arrived', () => {
    const { result, rerender } = renderForm({});
    act(() => {
      result.current.form.setValue('model.provider', 'openai', { shouldDirty: true });
      result.current.form.setValue('model.name', 'gpt-5', { shouldDirty: true });
    });

    rerender({ defaultModel: gatewayModel });

    expect(result.current.form.getValues('model')).toEqual({ provider: 'openai', name: 'gpt-5' });
  });

  it('leaves the model empty when a provider was picked before the default arrived', () => {
    const { result, rerender } = renderForm({});
    act(() => {
      // As the provider field does: a new provider clears the model, back to its empty starting value.
      result.current.form.setValue('model.name', '', { shouldDirty: true });
      result.current.form.setValue('model.provider', 'openai', { shouldDirty: true });
    });

    rerender({ defaultModel: gatewayModel });

    expect(result.current.form.getValues('model')).toEqual({ provider: 'openai', name: '' });
  });

  it('leaves the provider empty when only a model was picked before the default arrived', () => {
    const { result, rerender } = renderForm({});
    act(() => result.current.form.setValue('model.name', 'gpt-5', { shouldDirty: true }));

    rerender({ defaultModel: gatewayModel });

    expect(result.current.form.getValues('model')).toEqual({ provider: '', name: 'gpt-5' });
  });

  it("keeps an existing scorer's model", () => {
    const model = { provider: 'anthropic', name: 'claude-haiku-5-5' };
    const { result, rerender } = renderForm({ initialValues: { name: 'Tone', model } });

    rerender({ initialValues: { name: 'Tone', model }, defaultModel: gatewayModel });

    expect(result.current.form.getValues('model')).toEqual(model);
  });
});
