import type { ReactNode } from 'react';
import { PageLayout } from '@/ds/components/PageLayout';

export type TracesExplorerLayoutProps = {
  breadcrumbs?: ReactNode;
  /** Navigation pinned under the header (e.g. view tabs). */
  tabs?: ReactNode;
  /** Controls pinned under the header, next to the tabs. */
  actionRow?: ReactNode;
  /** The page body: `TracesExplorer.Body`, or `TracesExplorer.Skeleton` while the host loads what it needs to draw it. */
  children: ReactNode;
};

/** The traces page frame: breadcrumbs and pinned controls above the body. */
export function TracesExplorerLayout({ breadcrumbs, tabs, actionRow, children }: TracesExplorerLayoutProps) {
  const pinned =
    tabs || actionRow ? (
      <>
        {tabs}
        {actionRow}
      </>
    ) : undefined;

  return (
    <PageLayout variant="page" breadcrumbs={breadcrumbs} actionRow={pinned}>
      {children}
    </PageLayout>
  );
}
