import type { DatasetRecord } from '@mastra/client-js';
import { useAddDatasetItemPending } from './add-dataset-item-pending';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';

const CREATE_DATASET_VALUE = '__create-dataset__';

export interface DatasetPickerProps {
  /** The datasets to pick from, as the host loaded them. */
  datasets: DatasetRecord[];
  /** The picked dataset id; `''` when none is picked yet. */
  value: string;
  onValueChange: (datasetId: string) => void;
  /** When set, "Create dataset" is offered first and calls this instead of selecting. */
  onCreateDataset?: () => void;
}

/** Picks the dataset the item goes to. The host keeps the pick, so it can pass that dataset as the target. */
export function DatasetPicker({ datasets, value, onValueChange, onCreateDataset }: DatasetPickerProps) {
  const isAdding = useAddDatasetItemPending();
  // The host shows the skeleton until the picked dataset is listed (a just-created one lands after a refetch).
  const isListed = datasets.some(dataset => dataset.id === value);

  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select
        // Base UI resets an unmatched non-null value to null when items change; null means "no selection".
        value={isListed ? value : null}
        onValueChange={next => {
          if (next === CREATE_DATASET_VALUE) onCreateDataset?.();
          else if (next) onValueChange(next);
        }}
        disabled={isAdding}
      >
        <SelectTrigger aria-label="Dataset" className="sm:max-w-sm">
          <SelectValue placeholder="Select a dataset" />
        </SelectTrigger>
        <SelectContent>
          {onCreateDataset && (
            <>
              <SelectItem value={CREATE_DATASET_VALUE}>
                <span className="flex items-center gap-2">
                  <Icon size="sm">
                    <IconPlusMedium aria-hidden />
                  </Icon>
                  Create dataset
                </span>
              </SelectItem>
              {datasets.length > 0 && <SelectSeparator />}
            </>
          )}
          {datasets.length === 0 && !onCreateDataset ? (
            <Txt as="p" variant="body" tone="muted" className="px-2 py-4 text-center">
              No datasets available
            </Txt>
          ) : (
            datasets.map(dataset => (
              <SelectItem key={dataset.id} value={dataset.id}>
                {dataset.name}
              </SelectItem>
            ))
          )}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** The dataset picker while the host loads the datasets. */
export function DatasetPickerSkeleton() {
  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select value={null} disabled>
        <SelectTrigger aria-label="Dataset" className="sm:max-w-sm">
          <SelectValue placeholder="Loading datasets…" />
        </SelectTrigger>
      </Select>
    </Field>
  );
}
