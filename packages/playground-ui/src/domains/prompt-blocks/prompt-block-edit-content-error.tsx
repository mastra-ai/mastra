import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';

export interface PromptBlockEditContentErrorProps {
  /** Goes back to the latest version. */
  onClearVersion: () => void;
}

/** The edit page's body when the picked version failed to load. */
export function PromptBlockEditContentError({ onClearVersion }: PromptBlockEditContentErrorProps) {
  return (
    <EmptyState
      variant="fill"
      tone="error"
      titleSlot="Couldn't load this version"
      descriptionSlot="Edit the latest version instead, or pick another one."
      actionSlot={
        <Button icon={<IconEyeOpen />} type="button" size="sm" onClick={onClearVersion}>
          View latest version
        </Button>
      }
    />
  );
}
