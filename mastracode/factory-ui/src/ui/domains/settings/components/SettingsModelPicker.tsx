import { MODEL_ID_PATTERN } from '@internal/factory-contract';
import {
  catalogModelPickerValue,
  findPickerModel,
  modelPickerProviders,
  renderPackProviderIcon,
} from '@mastra/playground-ui/domains/factory';
import { ModelPicker, catalogModelPickerValue as idPickerValue } from '@mastra/playground-ui/domains/llm';
import type { ModelPickerValue } from '@mastra/playground-ui/domains/llm';
import { IconSparklesTwo } from '@mastra/playground-ui/icons/central/IconSparklesTwo';
import { formatModelName } from '@mastra/playground-ui/utils/model';
import { useMemo } from 'react';

import type { AvailableModelOption } from '../../../../hooks/useAvailableModels';

/** Value the picker reports when the caller's `auto` choice is picked. */
const AUTO_VALUE = 'auto';

export interface SettingsModelPickerProps {
  models: AvailableModelOption[];
  value: string;
  onValueChange: (value: string) => void;
  /** Offers "Auto": picking it reports `'auto'`, and the field shows the model Auto currently resolves to. */
  auto?: { effectiveModelId?: string | null };
  placeholder?: string;
  /** Search also offers a typed `provider/model` id the catalog doesn't list. Off where only the catalog's models can be saved. */
  customModels?: boolean;
  disabled?: boolean;
  /** What the field picks, e.g. "Observer model". The picked model is added to it. */
  'aria-label'?: string;
}

/**
 * The model picker of Factory's settings: the shared one, as a form field. Search also takes a `provider/model` id the
 * catalog doesn't list, and a saved model the catalog no longer lists still shows as picked.
 */
export function SettingsModelPicker({
  models,
  value,
  onValueChange,
  auto,
  placeholder = 'Select model',
  customModels = true,
  disabled,
  'aria-label': ariaLabel,
}: SettingsModelPickerProps) {
  const onAuto = auto !== undefined && value === AUTO_VALUE;
  const effectiveModelId = auto?.effectiveModelId ?? undefined;
  const picked = value && !onAuto ? pickerValue(models, value) : undefined;
  const shown = shownName({ onAuto, effectiveModelId, picked, placeholder });
  // A gateway catalog has thousands of models.
  const providers = useMemo(() => modelPickerProviders(models), [models]);

  return (
    <ModelPicker
      appearance="field"
      side="bottom"
      align="start"
      providers={providers}
      value={picked}
      // While on Auto, the model it runs on. Off Auto, the server's effective model is just the picked one.
      defaultModel={onAuto && effectiveModelId ? pickerValue(models, effectiveModelId) : undefined}
      onValueChange={selection =>
        onValueChange(findPickerModel(models, selection)?.id ?? `${selection.provider}/${selection.model}`)
      }
      customModel={modelId =>
        customModels && MODEL_ID_PATTERN.test(modelId) && !models.some(model => model.id === modelId)
          ? idPickerValue({ id: modelId })
          : undefined
      }
      leadingOption={
        auto && {
          label: 'Auto',
          icon: <IconSparklesTwo className="size-icon-sm" />,
          selected: onAuto,
          onSelect: () => {
            if (!onAuto) onValueChange(AUTO_VALUE);
          },
        }
      }
      busy={disabled}
      openOnSelectedProvider
      renderProviderIcon={renderPackProviderIcon}
      aria-label={ariaLabel ? `${ariaLabel}: ${shown}` : undefined}
    >
      {/* A picked model gets the shared trigger content: its provider's logo and name. */}
      {picked ? undefined : <UnpickedLabel onAuto={onAuto} shown={shown} />}
    </ModelPicker>
  );
}

/** The trigger while no model is picked: Auto with the model it runs on, or the caller's placeholder. */
function UnpickedLabel({ onAuto, shown }: { onAuto: boolean; shown: string }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {onAuto ? <IconSparklesTwo aria-hidden className="size-icon-sm shrink-0" /> : null}
      <span className="truncate">{shown}</span>
    </span>
  );
}

function shownName({
  onAuto,
  effectiveModelId,
  picked,
  placeholder,
}: {
  onAuto: boolean;
  effectiveModelId?: string;
  picked?: ModelPickerValue;
  placeholder: string;
}) {
  if (onAuto) return effectiveModelId ? `Auto (${formatModelName(effectiveModelId)})` : 'Auto';
  if (picked) return formatModelName(picked.model);
  return placeholder;
}

/** A saved model the catalog doesn't list (key removed, model retired) still shows as picked. */
function pickerValue(models: readonly AvailableModelOption[], modelId: string): ModelPickerValue | undefined {
  const option = models.find(model => model.id === modelId);
  return option ? catalogModelPickerValue(option) : idPickerValue({ id: modelId });
}
