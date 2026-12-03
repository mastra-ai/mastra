'use client';

import type { DatasetVersion } from '@mastra/react/hooks/datasets';
import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';
import { formatDate } from '@/utils/date-format';

export interface DatasetVersionsProps extends PickerTriggerProps {
  /** The dataset's versions, newest first, as the host loaded them (e.g. with `useAllDatasetVersions` from `@mastra/react/hooks/datasets`). */
  versions: DatasetVersion[];
  /** The pinned version; undefined means the latest. */
  value?: number;
  /** Called with the picked version, or undefined when the latest is picked. */
  onValueChange: (version: number | undefined) => void;
  /** The dataset's own version, offered as the latest while it has no version record yet (v0). */
  currentVersion?: number;
  /** Creation date of the dataset, shown for that latest version. */
  datasetCreatedAt?: string | Date;
}

function describeCreatedAt(createdAt: string | Date | undefined) {
  const formatted = createdAt ? formatDate(createdAt, 'date-time') : undefined;
  return formatted ? `Created ${formatted}` : undefined;
}

/** Picks a version of a dataset among the ones the host loaded. */
export function DatasetVersions({
  versions,
  value,
  onValueChange,
  currentVersion,
  datasetCreatedAt,
  size = 'md',
  ...trigger
}: DatasetVersionsProps) {
  const latestVersion = versions.find(version => version.isCurrent)?.version ?? currentVersion;
  const options = versions.map(version => ({
    label: version.isCurrent ? `Latest (v${version.version})` : `v${version.version}`,
    value: String(version.version),
    description: describeCreatedAt(version.createdAt),
  }));

  if (versions.length === 0 && latestVersion !== undefined) {
    options.push({
      label: `Latest (v${latestVersion})`,
      value: String(latestVersion),
      description: describeCreatedAt(datasetCreatedAt),
    });
  }

  return (
    <Combobox
      {...trigger}
      size={size}
      options={options}
      value={String(value ?? latestVersion ?? '')}
      onValueChange={nextValue => {
        const nextVersion = Number(nextValue);
        onValueChange(nextVersion === latestVersion ? undefined : nextVersion);
      }}
      placeholder="Select version"
      searchPlaceholder="Search versions"
      emptyText="No versions found."
      disabled={options.length === 0}
    />
  );
}

/** The version picker while the host loads the versions. */
export function DatasetVersionsSkeleton({ size = 'md', ...trigger }: PickerTriggerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Loading versions..." disabled />;
}

/** The version picker when the versions failed to load. */
export function DatasetVersionsError({ size = 'md', ...trigger }: PickerTriggerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Versions unavailable" disabled />;
}
