import type { BoardItemRow } from '../storage/domains/work-items/base.js';

/**
 * Signed-in people carry their auth provider's user id (WorkOS `user_…`).
 * Every system writer of a phase move or `createdBy` stamps a kebab-case name
 * or a `namespace:` id instead (`factory-held-card-sweep`, `intake-route:…`,
 * `agent:…`, `factory-project:…`), so accepting only the person shape means a
 * new system actor can never be credited.
 */
const PERSON_ID = /^user_[A-Za-z0-9]+$/;

function isPerson(actorId: string | undefined): actorId is string {
  return actorId !== undefined && PERSON_ID.test(actorId);
}

/**
 * The person behind a work item's run: whoever last moved it between phases,
 * else its creator. Returns `undefined` when no person touched the card, so
 * automation is never credited.
 */
export function resolveWorkItemHumanUserId(item: Pick<BoardItemRow, 'stageHistory' | 'createdBy'>): string | undefined {
  for (let i = item.stageHistory.length - 1; i >= 0; i--) {
    const by = item.stageHistory[i]!.by;
    if (isPerson(by)) return by;
  }
  return isPerson(item.createdBy) ? item.createdBy : undefined;
}
