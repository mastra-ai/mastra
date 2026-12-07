import { isHumanActorId } from '@internal/factory-contract';
import type { BoardItemRow } from '../storage/domains/work-items/base.js';

/**
 * Ids Factory's own writers stamp on a phase move or `createdBy`. Namespaced ids
 * (`agent:…`, `intake-route:…`, `gitlab:…`, `factory:new-project`) are skipped by
 * shape, so only bare system names are listed. Person ids are whatever the auth
 * provider issues (WorkOS `user_…`, better-auth, custom providers), so they are
 * recognised by not being a system actor rather than by their format.
 */
const SYSTEM_ACTORS = new Set([
  'local',
  '__factory_poll__',
  'factory-held-card-sweep',
  'factory-intake-route',
  'factory-intake-route-again',
  'factory-external-orchestrator',
  'factory-slack',
  'factory-pr-provenance',
  'linear-connect-events',
]);

export function isPerson(actorId: string | undefined): actorId is string {
  return isHumanActorId(actorId) && !actorId.includes(':') && !SYSTEM_ACTORS.has(actorId);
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
