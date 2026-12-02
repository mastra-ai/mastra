'use client';

import type { DatasetRecord } from '@mastra/client-js';
import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetComboboxProps extends PickerTriggerProps {
  /** The datasets to pick from, as the host loaded them. */
  datasets: Pick<DatasetRecord, 'id' | 'name'>[];
  value?: string;
  /** Called with the picked dataset id. When omitted, picking a dataset navigates to it. */
  onValueChange?: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
}

/** Picks a dataset among the ones the host loaded. */
export function DatasetCombobox({
  datasets,
  value,
  onValueChange,
  placeholder = 'Select a dataset',
  searchPlaceholder = 'Search datasets',
  emptyText = 'No datasets found.',
  disabled = false,
  ...trigger
}: DatasetComboboxProps) {
  const { navigate, paths } = useLinkComponent();

  const handleValueChange = (newDatasetId: string) => {
    if (onValueChange) {
      onValueChange(newDatasetId);
    } else if (newDatasetId && newDatasetId !== value) {
      navigate(paths.datasetLink(newDatasetId));
    }
  };

  return (
    <Combobox
      {...trigger}
      options={datasets.map(dataset => ({ label: dataset.name, value: dataset.id }))}
      value={value}
      onValueChange={handleValueChange}
      placeholder={placeholder}
      searchPlaceholder={searchPlaceholder}
      emptyText={emptyText}
      disabled={disabled}
    />
  );
}

/** The dataset picker while the host loads the datasets. */
export function DatasetComboboxSkeleton(trigger: PickerTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading datasets..." disabled />;
}

/** The dataset picker when the datasets failed to load. */
export function DatasetComboboxError(trigger: PickerTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Datasets unavailable" disabled />;
}
