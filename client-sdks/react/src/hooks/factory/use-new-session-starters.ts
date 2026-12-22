import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { InstalledBoardInfo, WorkItemStartersResponse } from '@mastra/client-js';
import { useQuery } from '@tanstack/react-query';

import { useFactory } from './context';
import { useBoardCatalog } from './use-boards';
import { workItemStartersQueryOptions } from './use-work-items';

/** What a new session's starters are built from. */
export interface NewSessionStarters {
  /** The project's default board: the starters count on it and speak of its phases. */
  board: InstalledBoardInfo;
  /** What the server counted on that board for each starter. */
  counts: WorkItemStartersResponse;
  /** When the counts were read, in milliseconds since the epoch. */
  countedAt: number;
}

/**
 * What a new session's starters are built from, once both the counts and the board catalog are read.
 * Until then it is `undefined`, and it stays so when the project has no default board or the server is
 * too old to count starters: a new session then offers none.
 */
export function useNewSessionStarters(factoryProjectId: string): NewSessionStarters | undefined {
  const counts = useQuery(workItemStartersQueryOptions(useFactory(factoryProjectId)));
  const board = useBoardCatalog(factoryProjectId).data?.find(entry => entry.id === DEFAULT_BOARD_ID);
  if (!counts.data || !board) return undefined;
  return { board, counts: counts.data, countedAt: counts.dataUpdatedAt };
}
