import type { ReactNode } from 'react';
import { ModelNotice } from '@/domains/llm/model-notice';
import { ModelPicker } from '@/domains/llm/model-picker';
import type { ModelPickerProps } from '@/domains/llm/model-picker';
import type { ModelPickerProvider, ModelPickerValue } from '@/domains/llm/model-picker-types';
import { Badge } from '@/ds/components/Badge';
import { Skeleton } from '@/ds/components/Skeleton';
import { IconLock } from '@/ds/icons/central/IconLock';

/**
 * The model a chat runs on, as the composer's picker shows it. The host app owns the data (which providers and
 * models, what the agent runs on, what a pick does); the composer owns how it looks.
 */
export interface AgentChatModel extends Pick<ModelPickerProps, 'reset' | 'unavailableReason'> {
  /** Providers in display order. A provider's `notice` says what stops its models from running. */
  providers: ModelPickerProvider[];
  value?: ModelPickerValue;
  onValueChange: (value: ModelPickerValue) => void;
  /** The agent's own model, marked "Default" in the list. */
  defaultModel?: ModelPickerValue;
  /** While the providers load, the composer holds the picker's place. */
  loading?: boolean;
  /** An admin fixed the model: the composer shows this label instead of the picker. */
  lockedLabel?: string;
  /** Under the composer, above the picked provider's notice: e.g. a model an admin no longer allows. */
  warning?: ReactNode;
}

/** The composer's model picker, in the action row. */
export function ComposerModelPicker({ model }: { model: AgentChatModel }) {
  if (model.loading) {
    // Lighter than the default `bg-muted`: on the composer's light surface it reads as a placeholder, not a pill.
    return (
      <Skeleton
        className="h-control-sm w-32 rounded-full bg-fill-subtle before:via-fill"
        data-testid="composer-model-switcher-skeleton"
      />
    );
  }
  if (model.lockedLabel) {
    return (
      <Badge icon={<IconLock />} data-testid="composer-model-locked">
        {model.lockedLabel}
      </Badge>
    );
  }
  return (
    <ModelPicker
      providers={model.providers}
      value={model.value}
      onValueChange={model.onValueChange}
      defaultModel={model.defaultModel}
      reset={model.reset}
      unavailableReason={model.unavailableReason}
      openOnSelectedProvider
      triggerClassName="max-w-48"
    />
  );
}

/** Under the composer: the host's warning, then what the picked model's provider needs to run. */
export function ComposerModelNotices({ model }: { model: AgentChatModel }) {
  if (model.loading) return null;
  const notice = model.providers.find(provider => provider.id === model.value?.provider)?.notice;
  if (!model.warning && !notice) return null;
  return (
    // Only the provider's notice? It waits for the open composer: the one-line composer has no row for it.
    <div className="flex flex-col gap-1 px-3 pb-1.5" data-composer-open-only={model.warning ? undefined : true}>
      {model.warning ? (
        <ModelNotice data-testid="composer-model-stale-warning" role="alert">
          {model.warning}
        </ModelNotice>
      ) : null}
      {notice ? (
        <ModelNotice role="status" action={notice.action}>
          {notice.message}
        </ModelNotice>
      ) : null}
    </div>
  );
}
