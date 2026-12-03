import type { InstalledBoardInfo, WorkItem } from '@mastra/client-js';

import { createContext, useContext } from 'react';

/** The card the open thread works on, with the session's other cards and the boards they sit on. */
export interface SessionCardState {
  item: WorkItem | undefined;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo | undefined;
  boards: readonly InstalledBoardInfo[] | undefined;
  loading: boolean;
  failed: boolean;
  boardsLoading: boolean;
  boardsFailed: boolean;
}

/** A thread with no card. */
export const NO_SESSION_CARD: SessionCardState = {
  item: undefined,
  sessionItems: [],
  board: undefined,
  boards: undefined,
  loading: false,
  failed: false,
  boardsLoading: false,
  boardsFailed: false,
};

/**
 * The card the open thread works on, as the host read it (`useSessionCard` from `@mastra/react`).
 * `CardSessionFrame` provides it; without a provider the thread has no card.
 */
export const SessionCardContext = createContext<SessionCardState>(NO_SESSION_CARD);

export function useOpenSessionCard(): SessionCardState {
  return useContext(SessionCardContext);
}
