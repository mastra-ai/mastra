import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

export interface DatasetsPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Right of the header, e.g. the "New dataset" button. */
  headerActions?: ReactNode;
  /** The filters pinned above the list (`DatasetsToolbar`). */
  toolbar?: ReactNode;
  /** The list, its skeleton, the empty state or the error the host picked. */
  children: ReactNode;
}

/** The datasets page frame. It only places its slots: the host picks what fills them for each state. */
export function DatasetsPageLayout({ breadcrumbs, headerActions, toolbar, children }: DatasetsPageLayoutProps) {
  return (
    <PageLayout variant="page" breadcrumbs={breadcrumbs} headerActions={headerActions} actionRow={toolbar}>
      <h1 className="sr-only">Datasets</h1>
      {children}
    </PageLayout>
  );
}
