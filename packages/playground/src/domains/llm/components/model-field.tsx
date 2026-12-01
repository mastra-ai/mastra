import { ModelPicker, cleanProviderId } from '@mastra/playground-ui/domains/llm';
import type { ModelPickerProps } from '@mastra/playground-ui/domains/llm';
import { useModelPickerProviders } from '../hooks/use-model-picker-providers';
import { ProviderSetupNotice } from './provider-setup-notice';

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
}

/**
 * Provider and model in one field, for Studio's forms: the shared model picker with this Studio's providers, and the
 * notice that says what the picked model needs to run, with the guide to set it up.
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
}: ModelFieldProps) {
  const { providers, isLoading, resolveProviderId } = useModelPickerProviders();
  const picked = (saved?: ModelFieldValue) =>
    saved?.provider && saved.model ? { provider: resolveProviderId(saved.provider), model: saved.model } : undefined;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <ModelPicker
        appearance="field"
        aria-label={ariaLabel}
        side={side}
        align={align}
        triggerClassName={triggerClassName}
        providers={providers}
        value={picked(value)}
        defaultModel={picked(defaultModel)}
        onValueChange={next => onValueChange({ provider: cleanProviderId(next.provider), model: next.model })}
        reset={reset}
        busy={isLoading}
        openOnSelectedProvider
      />
      {value?.provider ? <ProviderSetupNotice provider={value.provider} /> : null}
    </div>
  );
}
