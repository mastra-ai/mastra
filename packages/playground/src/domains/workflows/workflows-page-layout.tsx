import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/workflows')];

export interface WorkflowsPageLayoutProps {
  /** The row under the header: the search and the schedules link, over a list or one on its way. */
  actionRow?: ReactNode;
  /** The list, its skeleton, or why there is none. */
  children: ReactNode;
}

/** The workflows page around what each of its states shows. It owns no state and fetches nothing. */
export function WorkflowsPageLayout({ actionRow, children }: WorkflowsPageLayoutProps) {
  return (
    <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />} actionRow={actionRow}>
      <h1 className="sr-only">Workflows</h1>
      {children}
    </PageLayout>
  );
}
