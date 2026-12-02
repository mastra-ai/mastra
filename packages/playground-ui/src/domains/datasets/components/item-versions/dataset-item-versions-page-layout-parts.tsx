import type { DatasetItemVersion } from '@mastra/react/hooks/datasets';
import type { ReactNode } from 'react';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Card, CardContent, CardHeader } from '@/ds/components/Card';
import { EmptyState } from '@/ds/components/EmptyState';
import { Metadata } from '@/ds/components/Metadata';
import { PageLayout } from '@/ds/components/PageLayout';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { IconChanges } from '@/ds/icons/central/IconChanges';
import { IconColumns3 } from '@/ds/icons/central/IconColumns3';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { formatDate } from '@/utils/date-format';

export interface DatasetItemVersionsPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Right of the header: `DatasetItemVersionsPageLayout.DiffToggle` once two versions can be diffed. */
  headerActions?: ReactNode;
  /** The left column: a `DatasetItemVersionsPageLayout.Side`. */
  left: ReactNode;
  /** The right column, compared with the left one. */
  right: ReactNode;
}

/** The item version history page's frame: two versions side by side. It only places its slots. */
export function DatasetItemVersionsPageLayoutRoot({
  breadcrumbs,
  headerActions,
  left,
  right,
}: DatasetItemVersionsPageLayoutProps) {
  return (
    <PageLayout variant="page" body="fixed" breadcrumbs={breadcrumbs} headerActions={headerActions}>
      <h1 className="sr-only">Item Version History</h1>
      <div className="grid min-h-0 grid-cols-1 gap-4 md:grid-cols-2">
        {left}
        {right}
      </div>
    </PageLayout>
  );
}

export interface DatasetItemVersionsSideProps {
  /** The version picker: `DatasetItemVersionsPageLayout.VersionSelect` or its skeleton. */
  select: ReactNode;
  /** The version's details (`DatasetItemDetails`), their skeleton, or a note. */
  children: ReactNode;
}

/** One column: its version picker over that version's details. */
export function DatasetItemVersionsSide({ select, children }: DatasetItemVersionsSideProps) {
  return (
    <Card className="grid min-h-0 grid-rows-[auto_1fr] overflow-hidden">
      <CardHeader>{select}</CardHeader>
      <CardContent className="grid content-start gap-5 overflow-y-auto">{children}</CardContent>
    </Card>
  );
}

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

function SelectFrame({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-[auto_1fr] items-center gap-4">
      <IconHistory className="size-icon-md opacity-50" />
      {children}
    </div>
  );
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
    <SelectFrame>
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
    </SelectFrame>
  );
}

/** The version picker while the host loads the versions. */
export function DatasetItemVersionSelectSkeleton({ label }: Pick<DatasetItemVersionSelectProps, 'label'>) {
  return (
    <SelectFrame>
      <Select value={null} disabled>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder="Loading versions..." className="flex-1" />
        </SelectTrigger>
      </Select>
    </SelectFrame>
  );
}

/** A column's details while the host loads that version. */
export function DatasetItemVersionLoading() {
  return (
    <Txt as="p" variant="body" tone="muted" role="status">
      Loading...
    </Txt>
  );
}

/** A column with nothing to show: the version is missing, or failed to load. */
export function DatasetItemVersionNote({ children }: { children: ReactNode }) {
  return (
    <Txt as="p" variant="body" tone="muted">
      {children}
    </Txt>
  );
}

/** The right column before the user picks a version to compare with. */
export function DatasetItemVersionNotPicked() {
  return (
    <EmptyState
      className="h-full"
      titleSlot="No version selected"
      descriptionSlot="Pick a version above to compare it with the one on the left."
    />
  );
}

/** Switches between the side-by-side view and the diff. */
export function DatasetItemVersionsDiffToggle({ isDiffView, onToggle }: { isDiffView: boolean; onToggle: () => void }) {
  return (
    <Button icon={isDiffView ? <IconColumns3 /> : <IconChanges />} variant="ghost" size="sm" onClick={onToggle}>
      {isDiffView ? 'Default view' : 'Diff view'}
    </Button>
  );
}
