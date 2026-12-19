import type { BoardCatalogResponse, InstalledBoardInfo, WorkItem } from '@mastra/client-js';

import { createContext, useContext } from 'react';

/** The card the open thread works on, with the session's other cards and the boards they sit on. */
export interface SessionCardState {
  item: WorkItem | undefined;
  sessionItems: readonly WorkItem[];
  board: InstalledBoardInfo | undefined;
  /** The project's boards; undefined until the host has read them. */
  boards: readonly InstalledBoardInfo[] | undefined;
  /**
   * The agents the boards' phases may name, the default one first: the stage bar names the agent that runs
   * a phase, unless it is the default. Undefined until read, and from a server older than phase agents.
   */
  agents?: BoardCatalogResponse['agents'];
}

/** A thread with no card. */
export const NO_SESSION_CARD: SessionCardState = {
  item: undefined,
  sessionItems: [],
  board: undefined,
  boards: undefined,
};

/**
 * The card the open thread works on, as the host read it (`useSessionCard` from `@mastra/react`).
 * `CardSessionFrame` provides it; without a provider the thread has no card.
 */
export const SessionCardContext = createContext<SessionCardState>(NO_SESSION_CARD);

export function useOpenSessionCard(): SessionCardState {
  return useContext(SessionCardContext);
}
