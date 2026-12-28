import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';

import { PanelHeading } from '../index';
import type { PullRequestSubscription } from '../index';
import { CappedRows } from './capped-rows';
import { CardPanelRelatedCardLink } from './related-card-link';

export function RelatedCards({
  related,
  boards,
  repository,
  liveSessions,
  subscriptions,
}: {
  related: readonly WorkItem[];
  boards: readonly InstalledBoardInfo[] | undefined;
  repository: string | undefined;
  /** The related cards' sessions the viewer can still open, out of `relatedSessionIds`. */
  liveSessions: readonly string[];
  subscriptions: readonly PullRequestSubscription[];
}) {
  if (related.length === 0) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <PanelHeading detail={related.length}>Related cards</PanelHeading>
      <CappedRows
        items={related}
        render={item => (
          <CardPanelRelatedCardLink
            key={item.id}
            item={item}
            boards={boards}
            repository={repository}
            liveSessions={liveSessions}
            subscriptions={subscriptions}
          />
        )}
      />
    </div>
  );
}
