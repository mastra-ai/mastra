import { Button } from '@/ds/components/Button';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Txt } from '@/ds/components/Txt';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

export interface DatasetPickerLoadErrorProps {
  /** Asks for the datasets again (e.g. the list's `refetch`). */
  onRetry: () => void;
  /** When set, creating a dataset stays offered, since it does not need the list. */
  onCreateDataset?: () => void;
}

/** The dataset field when the host failed to load the datasets: it says so and offers to try again. */
export function DatasetPickerLoadError({ onRetry, onCreateDataset }: DatasetPickerLoadErrorProps) {
  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <div role="alert" className="flex flex-wrap items-center gap-2">
        <Txt as="span" variant="body-sm" tone="muted">
          Could not load the datasets.
        </Txt>
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Try again
        </Button>
        {onCreateDataset && (
          <Button size="sm" variant="ghost" icon={<IconPlusMedium />} onClick={onCreateDataset}>
            Create dataset
          </Button>
        )}
      </div>
    </Field>
  );
}
