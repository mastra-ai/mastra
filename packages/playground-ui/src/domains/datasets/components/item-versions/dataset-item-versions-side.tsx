import type { ReactNode } from 'react';
import { Card, CardContent, CardHeader } from '@/ds/components/Card';
import { DataPanel } from '@/ds/components/DataPanel';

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

/** A column's details while the host loads that version. */
export const DatasetItemVersionLoading = () => <DataPanel.LoadingData>Loading version</DataPanel.LoadingData>;
