import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

export interface ExperimentPageLayoutProps {
  /** `ExperimentBreadcrumbs` once the host has the experiment, `ExperimentBreadcrumbsSkeleton` otherwise. */
  breadcrumbs: ReactNode;
  /** Right of the header, e.g. `ExperimentHeaderActions` once the host has the experiment. */
  headerActions?: ReactNode;
  /** The run's progress, its KPIs and results, or the state the host picked. */
  children: ReactNode;
}

/** An experiment page's frame. It only places its slots: the host picks what fills them for each state. */
export function ExperimentPageLayout({ breadcrumbs, headerActions, children }: ExperimentPageLayoutProps) {
  return (
    <PageLayout variant="page" breadcrumbs={breadcrumbs} headerActions={headerActions}>
      {children}
    </PageLayout>
  );
}
