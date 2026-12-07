import { PromptBlockPickerFrame } from './prompt-block-picker-frame';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';

export interface PromptBlockPickerDialogErrorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Loads the prompt blocks again. */
  onRetry: () => void;
}

/** The prompt block picker when the prompt blocks failed to load. */
export function PromptBlockPickerDialogError({ open, onOpenChange, onRetry }: PromptBlockPickerDialogErrorProps) {
  return (
    <PromptBlockPickerFrame open={open} onOpenChange={onOpenChange}>
      <EmptyState
        tone="error"
        titleSlot="Couldn't load prompt blocks"
        actionSlot={
          <Button type="button" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    </PromptBlockPickerFrame>
  );
}
