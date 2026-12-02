import { ActionRow } from '@mastra/playground-ui/components/ActionRow';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { ReactNode } from 'react';

export interface ReviewQueueLayoutProps {
  breadcrumbs?: ReactNode;
  /** Start of the toolbar. */
  filters?: ReactNode;
  /** End of the toolbar, left out when there is none. */
  actions?: ReactNode;
  list: ReactNode;
  /** The open item's drawer. Keep it mounted while the list shows, so it animates out when closed. */
  detail?: ReactNode;
}

/** The review queue page: the toolbar above the list, and the drawer of the open item. It only places its slots. */
export function ReviewQueueLayout({ breadcrumbs, filters, actions, list, detail }: ReviewQueueLayoutProps) {
  return (
    <PageLayout
      variant="page"
      breadcrumbs={breadcrumbs}
      actionRow={
        <ActionRow>
          <ActionRow.Start>{filters}</ActionRow.Start>
          {actions && <ActionRow.End>{actions}</ActionRow.End>}
        </ActionRow>
      }
    >
      <h1 className="sr-only">Review Queue</h1>
      <div className="grid h-full min-h-0 w-full grid-cols-1 gap-6 overflow-hidden">
        <div className="min-h-0 w-full overflow-hidden">{list}</div>
        {detail}
      </div>
    </PageLayout>
  );
}
