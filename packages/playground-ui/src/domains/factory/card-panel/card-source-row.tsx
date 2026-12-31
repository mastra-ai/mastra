import type { WorkItem } from '@mastra/client-js';
import { CARD_SOURCES } from '../board';
import {
  CardSourceRow as SharedCardSourceRow,
  cardLabels,
  sourceMetadata,
  workItemReference,
  sourceState,
  CardMetadataLabels,
} from '../index';

export function CardPanelSourceRow({
  item,
  url,
  repository,
}: {
  item: WorkItem;
  url: string | undefined;
  repository: string | undefined;
}) {
  const metadata = sourceMetadata(item);
  return (
    <SharedCardSourceRow
      reference={workItemReference(item, repository) ?? CARD_SOURCES[item.source].label}
      url={url}
      state={sourceState(item)}
      labels={cardLabels(metadata).length > 0 ? <CardMetadataLabels metadata={metadata} /> : undefined}
    />
  );
}
