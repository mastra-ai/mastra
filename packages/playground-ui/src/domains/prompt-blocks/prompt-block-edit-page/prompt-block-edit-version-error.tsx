import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';

export interface PromptBlockEditVersionErrorProps {
  /** Goes back to the latest version. */
  onViewLatest: () => void;
}

/** Takes the editor's place when the picked version failed to load. */
export function PromptBlockEditVersionError({ onViewLatest }: PromptBlockEditVersionErrorProps) {
  return (
    <EmptyState
      variant="fill"
      layout="split"
      tone="error"
      iconSlot={<EmptyStateArt name="prompts" state="failed" />}
      titleSlot="Couldn’t load this version"
      descriptionSlot="Edit the latest version instead, or pick another one."
      actionSlot={
        <Button icon={<IconEyeOpen />} type="button" size="sm" onClick={onViewLatest}>
          View latest version
        </Button>
      }
    />
  );
}
