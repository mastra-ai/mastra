import type { WorkItem } from '@mastra/client-js';
import { useCallback } from 'react';

import { useUpdateWorkItemMutation } from './use-work-items';

/** A session to record on a card as the card's chat session. */
export interface CardSessionBinding {
  workItemId: string;
  sessionId: string;
  threadId: string;
  /** The branch the card's sessions work on: playground-ui's `itemSessionSpec(item).branch`. */
  branch: string;
}

/**
 * Records a session on a card as its chat session, so the board and the card's other pages find it.
 * Pass it as `card.bindSession` to playground-ui's `useDraftSessionStart`, for a host whose session create
 * leaves the card unbound. The card list takes the card the server returns, and the promise resolves
 * once the session's cards are read again, so the session's page opens on its card.
 */
export function useBindCardSession(
  factoryProjectId: string | undefined,
): (binding: CardSessionBinding) => Promise<WorkItem> {
  const { mutateAsync } = useUpdateWorkItemMutation(factoryProjectId);
  return useCallback(
    ({ workItemId, ...chat }: CardSessionBinding) => mutateAsync({ id: workItemId, patch: { sessions: { chat } } }),
    [mutateAsync],
  );
}
