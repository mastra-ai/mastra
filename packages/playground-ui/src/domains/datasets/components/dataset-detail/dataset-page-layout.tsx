import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

export interface DatasetPageLayoutProps {
  /** The page's heading, read by assistive tech: the dataset's name once the host has it. */
  title: string;
  breadcrumbs: ReactNode;
  /** Right of the header: `DatasetHeaderActions`, with the host's own actions first. */
  headerActions?: ReactNode;
  /** The body: the items section, its skeleton, or `DatasetPageError`. */
  children: ReactNode;
  /** Beside the page: the open item's side panel. */
  itemPanel?: ReactNode;
}

/** A dataset page's frame. It only places its slots: the host picks what fills them for each state. */
export function DatasetPageLayout({ title, breadcrumbs, headerActions, children, itemPanel }: DatasetPageLayoutProps) {
  return (
    <div className="flex h-full min-h-0">
      <div className="h-full min-w-0 flex-1">
        <PageLayout variant="page" body="fixed" breadcrumbs={breadcrumbs} headerActions={headerActions}>
          <h1 className="sr-only">{title}</h1>
          <div className="h-full min-h-0">{children}</div>
        </PageLayout>
      </div>
      {itemPanel}
    </div>
  );
}
