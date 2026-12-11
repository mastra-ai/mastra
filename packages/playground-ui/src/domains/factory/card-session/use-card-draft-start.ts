import type { WorkItem } from '@mastra/client-js';
import type { CardSessionBinding } from '@mastra/react/hooks/factory';

import { useDraftSessionStart } from '../session/thread/chat/hooks/useDraftSessionStart';
import type { CardDraftStart } from './card-draft-view';

/** The session a card's draft starts, and the thread its first prompt goes to. */
export interface CardDraftSession {
  sessionId: string;
  threadId: string;
}

export interface CardDraftStartOptions {
  /** Whether the host can start the card's session now, e.g. once it knows the card's repository. */
  ready: boolean;
  /**
   * Creates the card's session, and whatever the host starts with it. Call `created` once the session
   * has an id, before anything that could record it on the card: a start that fails after that still
   * owns the session, so the draft stays to show the failure instead of opening it.
   */
  createSession: (item: WorkItem, created: (session: CardDraftSession) => void) => Promise<CardDraftSession>;
  /**
   * Records the created session on the card: `useBindCardSession` from `@mastra/react`. Hosts whose
   * `createSession` records it already omit the value.
   */
  bindSession?: (binding: CardSessionBinding) => Promise<unknown>;
}

/**
 * Starts a card's session from its draft, for `CardDraftView`'s `start`: `useDraftSessionStart` with the
 * card, whose thread opens in place. Mount it once per card draft, keyed by the draft's id.
 */
export function useCardDraftStart(
  item: WorkItem | undefined,
  { ready, createSession, bindSession }: CardDraftStartOptions,
): CardDraftStart {
  return useDraftSessionStart({
    ready: ready && item !== undefined,
    card: item && { item, bindSession },
    createSession: ({ created }) => {
      if (!item) throw new Error('The card is not loaded yet');
      return createSession(item, created);
    },
  });
}
