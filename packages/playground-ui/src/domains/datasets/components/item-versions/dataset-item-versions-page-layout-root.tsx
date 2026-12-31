import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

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
