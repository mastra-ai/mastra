import type { PhaseModel as PhaseModelChoice } from '@internal/factory-contract';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { ModelPackEntryLabel } from '../../models/model-pack-entry-label';
import { ModelPackSection } from '../../models/model-pack-section';
import { DEFAULT_THINKING_LEVEL, MODEL_ID_PATTERN } from '../../models/model-packs';
import type { AvailableModelOption } from '../../models/model-packs';
import { catalogModelPickerValue, findPickerModel, modelPickerProviders } from '../../models/model-picker-catalog';
import { renderPackProviderIcon } from '../../models/render-pack-provider-icon';
import { ALL_THINKING_LEVEL_OPTIONS, THINKING_LEVEL_LABELS } from '../../models/thinking-levels';
import { PanelRow } from '../panel-parts';
import type { PanelModelPacks } from './types';
import { ModelPicker } from '@/domains/llm';
import type { ModelPickerValue } from '@/domains/llm';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Skeleton } from '@/ds/components/Skeleton';
import { ThinkingLevelRamp } from '@/ds/components/ThinkingLevel';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import type { LinkComponent } from '@/ds/types/link-component';
import { formatModelName } from '@/utils/model';

const LABEL = 'Model';
const DEFAULT_NAME = 'Default';

function pickerValue(models: readonly AvailableModelOption[], modelId: string): ModelPickerValue {
  const listed = models.find(option => option.id === modelId);
  if (listed) return catalogModelPickerValue(listed);
  const slash = modelId.indexOf('/');
  return { provider: modelId.slice(0, slash), model: modelId.slice(slash + 1) };
}

/**
 * What Factory's code agent runs a phase on, picked like a session's model: one of the packs the project's
 * work-item runs share, or a single model with its thinking level. Unset, the phase runs on the default pack.
 */
export function PhaseModel({
  phaseName,
  model,
  modelPacks,
  models,
  modelPacksHref,
  disabled,
  LinkComponent,
  onChange,
}: {
  phaseName: string;
  /** Unset on the default pack. */
  model: PhaseModelChoice | undefined;
  modelPacks: PanelModelPacks;
  /** The models a phase can run on; empty until they load. */
  models: readonly AvailableModelOption[];
  /** Where the project's packs are made; unset on a host that has no such page. */
  modelPacksHref: string | undefined;
  disabled: boolean;
  LinkComponent: LinkComponent;
  /** Undefined puts the phase back on the default pack. */
  onChange: (model: PhaseModelChoice | undefined) => void;
}) {
  // A gateway catalog has thousands of models; build the picker's list once per catalog.
  const providers = useMemo(() => modelPickerProviders(models), [models]);

  if (modelPacks.status === 'loading') {
    return (
      <PanelRow label={LABEL}>
        <Skeleton className="h-5 w-24 motion-reduce:before:animate-none" />
      </PanelRow>
    );
  }

  if (modelPacks.status === 'error') {
    return (
      <PanelRow label={LABEL}>
        <div role="alert" className="flex min-w-0 items-center gap-1">
          <Txt as="span" variant="caption" className="text-destructive-foreground">
            Couldn&apos;t load
          </Txt>
          <Button variant="ghost" size="icon-sm" aria-label="Retry" tooltip="Retry" onClick={modelPacks.onRetry}>
            <IconArrowRotateCounterClockwise aria-hidden />
          </Button>
        </div>
      </PanelRow>
    );
  }

  const { packs, defaultPackId } = modelPacks;
  // With no shared packs a phase can't save a model, and its runs ignore one stored from before: only clearing it is offered.
  if (packs.length === 0) {
    return (
      <PanelRow label={LABEL}>
        <div className="flex min-w-0 items-center gap-1">
          <Txt as="span" variant="caption" tone="muted">
            {model ? 'Ignored, no shared packs' : 'No shared packs'}
          </Txt>
          {model && !disabled && (
            <Button size="sm" variant="ghost" onClick={() => onChange(undefined)}>
              Remove
            </Button>
          )}
          {modelPacksHref && (
            <Button size="sm" variant="ghost" render={<LinkComponent href={modelPacksHref} />}>
              Model settings
            </Button>
          )}
        </div>
      </PanelRow>
    );
  }

  const defaultPack = packs.find(pack => pack.id === defaultPackId);
  const pickedPackId = model?.kind === 'pack' ? model.packId : undefined;
  const pickedPack = packs.find(pack => pack.id === pickedPackId);
  // A pack out of the list stays picked, so the trigger shows what the phase points at.
  const missing = pickedPackId !== undefined && !pickedPack;
  const thinkingLevel = model?.kind === 'model' ? model.thinkingLevel : DEFAULT_THINKING_LEVEL;

  let summary: string;
  let trigger: ReactNode;
  if (model?.kind === 'model') {
    summary = `${formatModelName(model.modelId)}, thinking: ${THINKING_LEVEL_LABELS[model.thinkingLevel]}`;
    trigger = <ModelPackEntryLabel entry={model} />;
  } else if (pickedPackId !== undefined) {
    const name = pickedPack?.name ?? pickedPackId;
    summary = missing ? `${name}, not found` : name;
    trigger = <span className="min-w-0 flex-1 truncate text-start">{name}</span>;
  } else {
    // The default pack named once, marked as the default unless that is already its name.
    const name = defaultPack?.name ?? DEFAULT_NAME;
    const badged = name !== DEFAULT_NAME;
    summary = badged ? `${name} (default)` : name;
    trigger = (
      <>
        <span className="min-w-0 flex-1 truncate text-start">{name}</span>
        {badged && (
          <Badge variant="blue" size="xs">
            {DEFAULT_NAME}
          </Badge>
        )}
      </>
    );
  }

  return (
    <PanelRow label={LABEL}>
      {/* Takes the row's free width, so a long name truncates and the label keeps its own. */}
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
        {missing && (
          <Badge variant="destructive" size="sm" aria-hidden>
            Not found
          </Badge>
        )}
        <ModelPicker
          providers={providers}
          value={model?.kind === 'model' ? pickerValue(models, model.modelId) : undefined}
          onValueChange={selection => {
            const modelId = findPickerModel(models, selection)?.id ?? `${selection.provider}/${selection.model}`;
            onChange({ kind: 'model', modelId, thinkingLevel });
          }}
          customModel={query =>
            MODEL_ID_PATTERN.test(query) && !models.some(option => option.id === query)
              ? pickerValue(models, query)
              : undefined
          }
          renderProviderIcon={renderPackProviderIcon}
          header={
            <ModelPackSection
              packs={packs}
              selectedPackId={pickedPackId}
              defaultPackId={defaultPackId}
              disabled={disabled}
              onPick={pack => {
                if (pack.id !== pickedPackId) onChange({ kind: 'pack', packId: pack.id });
              }}
              renderProviderIcon={renderPackProviderIcon}
            />
          }
          settings={
            model?.kind === 'model' ? (
              <ThinkingLevelRamp
                options={ALL_THINKING_LEVEL_OPTIONS}
                value={model.thinkingLevel}
                label="Thinking"
                onChange={level => {
                  if (!disabled && level !== model.thinkingLevel) onChange({ ...model, thinkingLevel: level });
                }}
              />
            ) : undefined
          }
          reset={model ? { label: 'Use the default pack', onClick: () => onChange(undefined) } : undefined}
          busy={disabled}
          side="bottom"
          align="end"
          triggerClassName="min-w-0"
          aria-label={`${phaseName} model: ${summary}`}
        >
          <span className="flex min-w-0 items-center gap-1.5">{trigger}</span>
        </ModelPicker>
      </div>
    </PanelRow>
  );
}
