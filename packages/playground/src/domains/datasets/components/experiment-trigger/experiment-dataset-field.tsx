import { DatasetPickerIncomplete, DatasetPickerLoadError } from '@mastra/playground-ui/domains/datasets';
import { DatasetField } from './dataset-field';
import type { DatasetFieldProps } from './dataset-field';

export interface ExperimentDatasetFieldProps extends Omit<DatasetFieldProps, 'notice'> {
  /** Whether loading the datasets stopped on a failed page. */
  loadFailed: boolean;
  /** Loads the datasets again (e.g. the list's `refetch`). */
  onRetry: () => void;
}

/**
 * The dataset field over the datasets Studio loads. When no dataset loaded it says so and offers to try again;
 * when only some did, they stay pickable and a notice offers to load the others.
 */
export function ExperimentDatasetField({ loadFailed, onRetry, ...props }: ExperimentDatasetFieldProps) {
  // A first page lists datasets whenever a later one exists, so an empty list means none loaded.
  if (loadFailed && props.datasets.length === 0) return <DatasetPickerLoadError onRetry={onRetry} />;
  return <DatasetField {...props} notice={loadFailed && <DatasetPickerIncomplete onRetry={onRetry} />} />;
}
