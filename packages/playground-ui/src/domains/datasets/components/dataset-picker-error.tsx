'use client';

import { DatasetPickerLoadError } from './dataset-picker-load-error';

/** The dataset field when the host failed to load the datasets: retry, and "Create dataset" when offered. */
export function DatasetPickerError({
  onRetry,
  onCreateDataset,
}: {
  onRetry: () => void;
  onCreateDataset?: () => void;
}) {
  return <DatasetPickerLoadError onRetry={onRetry} onCreateDataset={onCreateDataset} />;
}
