import { LoadRetryNotice } from './load-retry-notice';
import { Button } from '@/ds/components/Button';
import { Field, FieldLabel } from '@/ds/components/Field';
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
      <LoadRetryNotice message="Could not load the datasets." onRetry={onRetry}>
        {onCreateDataset && (
          <Button type="button" size="sm" variant="ghost" icon={<IconPlusMedium />} onClick={onCreateDataset}>
            Create dataset
          </Button>
        )}
      </LoadRetryNotice>
    </Field>
  );
}
