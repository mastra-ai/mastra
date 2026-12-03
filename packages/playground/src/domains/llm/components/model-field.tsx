import { ModelPicker, cleanProviderId } from '@mastra/playground-ui/domains/llm';
import type { ModelPickerProps } from '@mastra/playground-ui/domains/llm';
import { useModelPickerProviders } from '../hooks/use-model-picker-providers';

/** A saved model: the provider as Studio stores it (`openai`, `custom`), and the model's id. */
export type ModelFieldValue = { provider: string; model: string };

export interface ModelFieldProps extends Pick<ModelPickerProps, 'reset' | 'side' | 'align'> {
  value?: ModelFieldValue;
  onValueChange: (value: ModelFieldValue) => void;
  /** Marked "Default" in the list, e.g. the agent's own model. */
  defaultModel?: ModelFieldValue;
  /** Replaces the trigger's own name, "Model: <picked model>". */
  'aria-label'?: string;
  triggerClassName?: string;
  /** Shows the model but can't change it, from the pointer or the keyboard. */
  readOnly?: boolean;
}

/**
 * Provider and model in one field, for Studio's forms: the shared model picker with this Studio's providers. What a
 * picked model needs to run shows in its popover (and the trigger turns the warning color), not under the field.
 */
export function ModelField({
  value,
  onValueChange,
  defaultModel,
  'aria-label': ariaLabel,
  triggerClassName,
  side = 'bottom',
  align = 'start',
  reset,
  readOnly = false,
}: ModelFieldProps) {
  const { providers, isLoading, resolveProviderId } = useModelPickerProviders();
  const picked = (saved?: ModelFieldValue) =>
    saved?.provider && saved.model ? { provider: resolveProviderId(saved.provider), model: saved.model } : undefined;
  // A pick on a saved model's provider keeps that model's own spelling (`custom`, not the registry's `acme/custom`),
  // so picking the agent's model back reads as the agent's model.
  const saved = (next: { provider: string; model: string }): ModelFieldValue => {
    const known = [value, defaultModel].find(
      entry => entry?.provider && resolveProviderId(entry.provider) === next.provider,
    );
    return { provider: known?.provider ?? cleanProviderId(next.provider), model: next.model };
  };

  return (
    <ModelPicker
      appearance="field"
      aria-label={ariaLabel}
      side={side}
      align={align}
      triggerClassName={triggerClassName}
      providers={providers}
      value={picked(value)}
      defaultModel={picked(defaultModel)}
      onValueChange={next => {
        if (!readOnly) onValueChange(saved(next));
      }}
      reset={reset}
      busy={isLoading}
      unavailableReason={readOnly ? 'Read-only' : undefined}
      openOnSelectedProvider
    />
  );
}
