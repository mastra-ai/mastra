import type { InstalledBoardInfo, PullRequestStatus, WorkItem } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { BoardNavigation } from '../index';

/** The repository a card's session works in. */
export interface CardPanelRepository {
  slug: string;
  provider?: 'github' | 'gitlab';
  projectRepositoryId?: string;
}

export interface CardWorkspaceSlots {
  repository?: { slug: string; provider: 'github' | 'gitlab' };
  changeRequest?: { badge: ReactNode; status: PullRequestStatus | undefined };
}

/** Renders the session's workspace section; absent when the card has no session yet. */
export type CardWorkspaceSlot = (slots?: CardWorkspaceSlots) => ReactNode;

/** What the card panel needs from the app it runs in: links, and the slots only that app draws. */
export interface CardPanelHost {
  LinkComponent: BoardNavigation['LinkComponent'];
  /** Where a related card opens: its session when it has one the viewer can open, its board otherwise. */
  relatedCardHref(item: WorkItem, session: { sessionId: string; threadId: string } | undefined): string;
  /** What the card's board run says it is doing; absent where the app can't read it. */
  cardRunState?(item: WorkItem, boards: readonly InstalledBoardInfo[] | undefined): ReactNode;
}

export const CardPanelHostContext = createContext<CardPanelHost | undefined>(undefined);

export function useCardPanelHost(): CardPanelHost {
  const host = useContext(CardPanelHostContext);
  if (!host) throw new Error('useCardPanelHost must be used inside CardPanelHostContext');
  return host;
}
