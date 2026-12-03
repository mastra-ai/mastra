import type { WorkItem } from '@mastra/client-js';
import { CardPanelBoardsError } from '@mastra/playground-ui/domains/factory';
import { CardDraftOverview } from '@mastra/playground-ui/domains/factory/card-session';
import type { DraftCard } from '@mastra/react/hooks/factory';
import { useWorkItemSessionRepositoryQuery } from '@mastra/react/hooks/factory';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { linkedSessionRepository } from '../hooks/useSessionRepository';
import { CardPanelSourceDescription } from './CardPanelSourceDescription';

const NO_BOARDS: readonly never[] = [];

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
  const repositoryFailed = Boolean(factory.error ?? lookup.error);
  const repository = repositoryFailed ? undefined : linkedSessionRepository(factory.data, resolved).repository;
  const boardsFailed = catalog.data === undefined && catalog.error !== null;
  return (
    <CardDraftOverview
      item={item}
      boards={catalog.data ?? (boardsFailed ? undefined : NO_BOARDS)}
      repository={repository}
      description={
        <CardPanelSourceDescription
          factoryId={factoryId}
          item={item}
          repository={repository}
          repositoryFailed={repositoryFailed}
        />
      }
      boardsError={boardsFailed ? <CardPanelBoardsError /> : undefined}
    />
  );
}
