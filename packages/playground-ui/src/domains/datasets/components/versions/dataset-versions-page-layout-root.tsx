import type { ReactNode } from 'react';
import { Column, Columns } from '@/ds/components/Columns';
import { PageLayout } from '@/ds/components/PageLayout';

export interface DatasetVersionsPageLayoutProps {
  breadcrumbs: ReactNode;
  /** Above the comparison: `DatasetVersionsPageLayout.Header` or its skeleton. */
  header?: ReactNode;
  /** The version pickers: `DatasetCompareVersionToolbar` or its skeleton. */
  toolbar?: ReactNode;
  /** The compared items, their skeleton, or what replaces them (an error, the "pick two versions" note). */
  children: ReactNode;
}

/** The dataset versions page's frame. It only places its slots: the host picks what fills them for each state. */
export function DatasetVersionsPageLayoutRoot({
  breadcrumbs,
  header,
  toolbar,
  children,
}: DatasetVersionsPageLayoutProps) {
  return (
    <PageLayout variant="page" body="fixed" breadcrumbs={breadcrumbs}>
      <h1 className="sr-only">Versions</h1>
      <div className="h-full overflow-hidden px-4 pb-4 md:px-8">
        <div className="grid h-full grid-rows-[auto_1fr] gap-4">
          {header ?? <div />}
          <Columns>
            <Column>
              {toolbar}
              {children}
            </Column>
          </Columns>
        </div>
      </div>
    </PageLayout>
  );
}
