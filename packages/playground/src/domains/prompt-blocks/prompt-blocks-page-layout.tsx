import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/prompts')];

export interface PromptBlocksPageLayoutProps {
  /** The header's actions: New prompt, over a list or one on its way. */
  headerActions?: ReactNode;
  /** The row under the header: the search, over a list or one on its way. */
  actionRow?: ReactNode;
  /** The list, its skeleton, or why there is none. */
  children: ReactNode;
}

/** The prompts page around what each of its states shows. It owns no state and fetches nothing. */
export function PromptBlocksPageLayout({ headerActions, actionRow, children }: PromptBlocksPageLayoutProps) {
  return (
    <PageLayout
      variant="page"
      breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
      headerActions={headerActions}
      actionRow={actionRow}
    >
      <h1 className="sr-only">Prompts</h1>
      {children}
    </PageLayout>
  );
}
