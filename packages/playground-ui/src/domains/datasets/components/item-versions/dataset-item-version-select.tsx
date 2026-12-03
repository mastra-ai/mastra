import type { DatasetItemVersion } from '@mastra/react/hooks/datasets';
import type { ReactNode } from 'react';
import { Badge } from '@/ds/components/Badge';
import { Metadata } from '@/ds/components/Metadata';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { formatDate } from '@/utils/date-format';

export interface DatasetItemVersionSelectProps {
  /** Names the picker, e.g. `Version` or `Compare version`. */
  label: string;
  /** The item's versions, as the host loaded them. */
  versions: DatasetItemVersion[];
  /** The picked dataset version; undefined when none is picked. */
  value?: number;
  /** A version shown but not pickable, e.g. the one in the other column. */
  disabledVersion?: number;
  placeholder?: string;
  onValueChange: (datasetVersion: number) => void;
}

/** Picks a version of the item. */
export function DatasetItemVersionSelect({
  label,
  versions,
  value,
  disabledVersion,
  placeholder = 'Select version',
  onValueChange,
}: DatasetItemVersionSelectProps) {
  return (
    <DatasetItemVersionSelectFrame>
      <Select value={value === undefined ? '' : String(value)} onValueChange={next => onValueChange(Number(next))}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder={placeholder} className="flex-1" />
        </SelectTrigger>
        <SelectContent>
          {versions.map(version => (
            <SelectItem
              key={version.datasetVersion}
              value={String(version.datasetVersion)}
              disabled={version.datasetVersion === disabledVersion}
            >
              <span className="flex w-full items-center gap-2">
                <Metadata>
                  <Metadata.Item>
                    <b>v. {version.datasetVersion}</b>
                  </Metadata.Item>
                  <Metadata.Item>
                    <Txt as="span" variant="caption" tone="muted">
                      {formatDate(new Date(version.updatedAt), 'date-time')}
                    </Txt>
                  </Metadata.Item>
                </Metadata>
                {version.isLatest ? (
                  <Badge variant="blue" size="xs" className="ml-auto">
                    Latest
                  </Badge>
                ) : null}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </DatasetItemVersionSelectFrame>
  );
}

function DatasetItemVersionSelectFrame({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[auto_1fr] items-center gap-4">
      <IconHistory className="size-icon-md opacity-50" />
      {children}
    </div>
  );
}

/** The version picker while the host loads the versions. */
export function DatasetItemVersionSelectSkeleton({ label }: Pick<DatasetItemVersionSelectProps, 'label'>) {
  return (
    <DatasetItemVersionSelectFrame>
      <Select value={null} disabled>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder="Loading versions..." className="flex-1" />
        </SelectTrigger>
      </Select>
    </DatasetItemVersionSelectFrame>
  );
}
