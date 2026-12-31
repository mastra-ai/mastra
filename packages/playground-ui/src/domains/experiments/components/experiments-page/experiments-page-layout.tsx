import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

export interface ExperimentsPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Right of the header, e.g. the "New experiment" button. */
  headerActions?: ReactNode;
  /** The filters and the comparison selection pinned above the list (`ExperimentsToolbar`). */
  toolbar?: ReactNode;
  /** The list, its skeleton, the empty state or the error the host picked. */
  children: ReactNode;
}

/** The experiments page frame. It only places its slots: the host picks what fills them for each state. */
export function ExperimentsPageLayout({ breadcrumbs, headerActions, toolbar, children }: ExperimentsPageLayoutProps) {
  return (
    <PageLayout variant="page" breadcrumbs={breadcrumbs} headerActions={headerActions} actionRow={toolbar}>
      <h1 className="sr-only">Experiments</h1>
      {children}
    </PageLayout>
  );
}
