import type { WorkItem } from '@mastra/client-js';
import { CardDraftOverview, CardDraftOverviewSkeleton } from '@mastra/playground-ui/domains/factory/card-session';
import type { CardDraftBoards } from '@mastra/playground-ui/domains/factory/card-session';
import { useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { linkedSessionRepository } from '../hooks/useSessionRepository';
import { CardPanelSourceDescription } from './CardPanelSourceDescription';

/** The draft panel's body: the card, and the repository a session started from it would work in. */
export function CardDraftPanelOverview({
  factoryId,
  item,
  boards,
  boardsError,
}: CardDraftBoards & {
  factoryId: string;
  item: WorkItem;
}) {
  const factory = useFactoryQuery(factoryId);
  const lookup = useWorkItemSessionRepositoryQuery(factoryId, item);
  if (factory.isPending || lookup.isPending) return <CardDraftOverviewSkeleton />;

  // A lookup for an earlier version of the card is not this card's repository; the start ignores it too.
  const resolved = !lookup.isPlaceholderData && lookup.data?.status === 'resolved' ? lookup.data : undefined;
  const repositoryFailed = Boolean(factory.error ?? lookup.error);
  const repository = repositoryFailed ? undefined : linkedSessionRepository(factory.data, resolved).repository;
  return (
    <CardDraftOverview
      item={item}
      boards={boards}
      repository={repository}
      description={
        <CardPanelSourceDescription
          factoryId={factoryId}
          item={item}
          repository={repository}
          repositoryFailed={repositoryFailed}
        />
      }
      boardsError={boardsError}
    />
  );
}
