import type { WorkItem } from '@mastra/client-js';
import type { DraftCard } from '@mastra/react/hooks/factory';
import { useState } from 'react';

import { useSessionHost } from '../session/thread/chat/context/SessionHostContext';
import { continuedCardDraftId } from '../session/thread/chat/context/transcriptKey';

/**
 * The card whose draft the page opened on, read once as it mounts. It outlives the route change from
 * the draft to its thread: a card's start opens the thread on the same page, so the page keeps
 * drawing the draft, and the transcript in it, instead of remounting as a plain thread.
 */
export function useDraftedCardId(): string | undefined {
  const [draftedCardId] = useState(useSessionHost().workItemId);
  return draftedCardId;
}

/**
 * The card whose draft the open thread continues, for `useCardSessionPanel`'s `draftedWorkItemId`:
 * the card the navigation from its draft names. Undefined on the draft itself and on a thread the
 * route went to any other way.
 */
export function useContinuedCardDraftId(): string | undefined {
  return continuedCardDraftId(useSessionHost().location.state);
}

/** What a card's draft page draws: `CardDraftView`'s error, not-found and loading parts, or the view on `item`. */
export type DraftedCardView =
  | { kind: 'error'; error: Error; retry: () => void }
  | { kind: 'not-found' }
  | { kind: 'loading' }
  | { kind: 'ready'; item: WorkItem };

/**
 * Picks what a card's draft page draws from `useDraftCard`. While the route is the card's draft, a
 * card that can't be read or is gone shows why. Once the thread the draft started owns the route, the
 * page keeps the card it last drew, so the conversation stays even when a later read finds the card gone.
 */
export function useDraftedCardView({ card, item }: DraftCard): DraftedCardView {
  const routedOnDraft = useSessionHost().workItemId !== undefined;
  const [shownItem, setShownItem] = useState(item);
  if (item && item !== shownItem) setShownItem(item);

  if (routedOnDraft) {
    if (card.isLoadingError) return { kind: 'error', error: card.error, retry: () => void card.refetch() };
    if (card.data === null) return { kind: 'not-found' };
  }
  const viewItem = routedOnDraft ? item : (item ?? shownItem);
  return viewItem ? { kind: 'ready', item: viewItem } : { kind: 'loading' };
}
