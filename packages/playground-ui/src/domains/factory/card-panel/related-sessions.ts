import type { WorkItem } from '@mastra/client-js';

import { relatedWorkItemIndex } from '../index';

/**
 * The sessions of the cards `item`'s panel lists as related. The host reads which of them the
 * viewer can still open and passes them back as `liveSessions`.
 */
export function relatedSessionIds(item: WorkItem, sessionItems: readonly WorkItem[]): string[] {
  const related = relatedWorkItemIndex(sessionItems)(item);
  return [...new Set(related.flatMap(card => Object.values(card.sessions).map(ref => ref.sessionId)))];
}
