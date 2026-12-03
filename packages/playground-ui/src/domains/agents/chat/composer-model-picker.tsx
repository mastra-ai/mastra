import type { AgentChatModel } from './composer-model';
import { ModelPicker } from '@/domains/llm/model-picker';
import { Badge } from '@/ds/components/Badge';
import { Skeleton } from '@/ds/components/Skeleton';
import { IconLock } from '@/ds/icons/central/IconLock';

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
