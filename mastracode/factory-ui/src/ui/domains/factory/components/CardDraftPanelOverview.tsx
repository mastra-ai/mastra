import type { WorkItem } from '@mastra/client-js';
import { CardDraftOverview } from '@mastra/playground-ui/domains/factory/card-session';
import type { DraftCard } from '@mastra/react/hooks/factory';
import { useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { linkedSessionRepository } from '../hooks/useSessionRepository';

/** The draft panel's body: the card, and the repository a session started from it would work in. */
export function CardDraftPanelOverview({
  factoryId,
  item,
  catalog,
}: {
  factoryId: string;
  item: WorkItem;
  catalog: DraftCard['catalog'];
}) {
  const factory = useFactoryQuery(factoryId);
  const lookup = useWorkItemSessionRepositoryQuery(factoryId, item);
  if (factory.isPending || lookup.isPending) return <CardDraftOverview.Skeleton />;

  // A lookup for an earlier version of the card is not this card's repository; the start ignores it too.
  const resolved = !lookup.isPlaceholderData && lookup.data?.status === 'resolved' ? lookup.data : undefined;
  const failure = factory.error ?? lookup.error;
  return (
    <CardDraftOverview
      item={item}
      boards={catalog.data ?? catalog.error ?? []}
      repository={failure ?? linkedSessionRepository(factory.data, resolved).repository}
    />
  );
}
