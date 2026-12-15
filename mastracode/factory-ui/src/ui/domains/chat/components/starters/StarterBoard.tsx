import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import { NewSessionStart } from '@mastra/playground-ui/domains/factory';
import { useBoardCatalog, useWorkItemStarters } from '@mastra/react/hooks/factory';

export function StarterBoard({ factoryId }: { factoryId: string }) {
  const counts = useWorkItemStarters(factoryId);
  const board = useBoardCatalog(factoryId).data?.find(entry => entry.id === DEFAULT_BOARD_ID);
  // A server too old to count starters answers 404, and starters speak of the default board: without either the page offers none.
  if (!counts.data || !board) return null;
  return <NewSessionStart.Starters board={board} counts={counts.data} countedAt={counts.dataUpdatedAt} />;
}
