import type { ReactNode } from 'react';
import { Card, CardContent, CardHeader } from '@/ds/components/Card';

export interface DatasetItemVersionsSideProps {
  /** The version picker: `DatasetItemVersionsPageLayout.VersionSelect` or its skeleton. */
  select: ReactNode;
  /** The version's details (`DatasetItemDetails`), their skeleton, or a note. */
  children: ReactNode;
}

/** One column: its version picker over that version's details. */
export function DatasetItemVersionsSide({ select, children }: DatasetItemVersionsSideProps) {
  return (
    <Card fill clip className="min-h-0">
      <CardHeader>{select}</CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
