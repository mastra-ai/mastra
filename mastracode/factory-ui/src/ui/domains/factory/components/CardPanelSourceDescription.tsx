import type { WorkItem } from '@mastra/client-js';
import { CardPanelDescription, CardPanelDescriptionSkeleton } from '@mastra/playground-ui/domains/factory';
import type { CardPanelRepository } from '@mastra/playground-ui/domains/factory';

import { useFactoryQuery } from '../../../../hooks/useFactories';
import { cardProjectRepositoryId } from '../boardRepository';
import { useSourceDescription } from './BoardCardDetails';

/** The card panel's description: reads the body from the card's source, then draws it, its skeleton or its error. */
export function CardPanelSourceDescription({
  factoryId,
  item,
  repository,
  repositoryFailed,
}: {
  factoryId: string;
  item: WorkItem;
  repository: CardPanelRepository | undefined;
  /** The session's repository couldn't be read, so a source needing it has no body to show. */
  repositoryFailed: boolean;
}) {
  const repositories = useFactoryQuery(factoryId).data?.repositories ?? [];
  const projectRepositoryId = cardProjectRepositoryId(repositories, item, repository?.projectRepositoryId);
  const query = useSourceDescription(item, projectRepositoryId, factoryId);
  if (query?.isLoading) return <CardPanelDescriptionSkeleton />;
  const failed = query !== undefined && (query.isError || (repositoryFailed && query.data === undefined));
  return (
    <CardPanelDescription
      item={item}
      source={query?.data?.description}
      note={failed ? <CardPanelDescription.Error /> : undefined}
    />
  );
}
