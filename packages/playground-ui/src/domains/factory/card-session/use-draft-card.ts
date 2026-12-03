import { useBoardCatalog, useWorkItemQuery } from '@mastra/react/hooks/factory';

import { boardOf } from '../card/board-flow';

/** The card a draft starts a session for, once its board's catalog has loaded, and that board. */
export function useDraftCard(factoryProjectId: string | undefined, workItemId: string | undefined) {
  const card = useWorkItemQuery(factoryProjectId, workItemId);
  const catalog = useBoardCatalog(factoryProjectId);
  const item = catalog.isPending ? undefined : (card.data ?? undefined);
  return { card, catalog, item, board: item && boardOf(catalog.data, item) };
}
