import type { DatasetVersion } from '@mastra/react/hooks/datasets';
import { LoadRetryNotice } from '../load-retry-notice';
import { Column } from '@/ds/components/Columns';
import { Metadata } from '@/ds/components/Metadata';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { formatDate } from '@/utils/date-format';

export interface DatasetCompareVersionToolbarProps {
  /** The dataset's versions, as the host loaded them (e.g. with `useAllDatasetVersions` from `@mastra/react/hooks/datasets`). */
  versions: DatasetVersion[];
  versionA?: string;
  versionB?: string;
  onVersionChange?: (versionA: string, versionB: string) => void;
}

/** Picks the two versions to compare among the ones the host loaded. */
export function DatasetCompareVersionToolbar({
  versions,
  versionA,
  versionB,
  onVersionChange,
}: DatasetCompareVersionToolbarProps) {
  const options = versions.map(version => {
    const versionLabel = `v${version.version}`;
    const dateLabel = formatDate(version.createdAt, 'date-time');
    const currentLabel = version.isCurrent ? '(current)' : undefined;
    return {
      value: String(version.version),
      label: [versionLabel, dateLabel, currentLabel].filter(label => label !== undefined).join(' '),
      content: (
        <Metadata>
          <Metadata.Item>{versionLabel}</Metadata.Item>
          {dateLabel && (
            <Metadata.Item>
              <Txt as="span" variant="caption" tone="muted">
                {dateLabel}
              </Txt>
            </Metadata.Item>
          )}
          {currentLabel && <Metadata.Item>{currentLabel}</Metadata.Item>}
        </Metadata>
      ),
    };
  });

  return (
    <Column.Toolbar className="grid w-full grid-cols-[1fr_1fr_1fr_10rem] gap-4">
      <div />
      <Select
        items={options}
        value={versionA ?? ''}
        onValueChange={(val: string) => onVersionChange?.(val, versionB ?? '')}
      >
        <SelectTrigger aria-label="Version A" size="md">
          <SelectValue placeholder="Select version" />
        </SelectTrigger>
        <SelectContent>
          {options.map(option => (
            <SelectItem key={option.value} value={option.value} label={option.label}>
              {option.content}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        items={options}
        value={versionB ?? ''}
        onValueChange={(val: string) => onVersionChange?.(versionA ?? '', val)}
      >
        <SelectTrigger aria-label="Version B" size="md">
          <SelectValue placeholder="Select an option" />
        </SelectTrigger>
        <SelectContent>
          {options.map(option => (
            <SelectItem key={option.value} value={option.value} label={option.label}>
              {option.content}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div />
    </Column.Toolbar>
  );
}

/** The version pickers while the host loads the versions. */
export function DatasetCompareVersionToolbarSkeleton() {
  return (
    <Column.Toolbar className="grid w-full grid-cols-[1fr_1fr_1fr_10rem] gap-4">
      <div />
      <Select value={null} disabled>
        <SelectTrigger aria-label="Version A" size="md">
          <SelectValue placeholder="Loading versions..." />
        </SelectTrigger>
      </Select>
      <Select value={null} disabled>
        <SelectTrigger aria-label="Version B" size="md">
          <SelectValue placeholder="Loading versions..." />
        </SelectTrigger>
      </Select>
      <div />
    </Column.Toolbar>
  );
}

export interface DatasetCompareVersionToolbarErrorProps {
  /** Loads the versions again (e.g. `useAllDatasetVersions().refetch`). */
  onRetry: () => void;
}

/** The version pickers when the host could not load any version: why, and a way to try again. */
export function DatasetCompareVersionToolbarError({ onRetry }: DatasetCompareVersionToolbarErrorProps) {
  return (
    <Column.Toolbar className="flex w-full items-center justify-center">
      <LoadRetryNotice message="Could not load the versions." onRetry={onRetry} />
    </Column.Toolbar>
  );
}
