import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import { StarterBoard as SharedStarterBoard } from '@mastra/playground-ui/domains/factory';
import { useQuery } from '@tanstack/react-query';
import { useBoardCatalog, useFactory, workItemStartersQueryOptions } from '@mastra/react/hooks/factory';

export function StarterBoard({ factoryId }: { factoryId: string }) {
  const counts = useQuery(workItemStartersQueryOptions(useFactory(factoryId)));
  const catalog = useBoardCatalog(factoryId);
  // A server too old to count starters answers 404: the page then offers none.
  if (!counts.data || catalog.isPending) return null;
  return (
    <SharedStarterBoard
      board={catalog.data?.find(board => board.id === DEFAULT_BOARD_ID)}
      starters={counts.data}
      now={new Date(counts.dataUpdatedAt)}
    />
  );
}
