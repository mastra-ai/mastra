import { isHumanActorId } from '@internal/factory-contract';
import type { BoardItemRow } from '../storage/domains/work-items/base.js';

/** Intake placement, event routes, the external orchestrator and GitLab sync also stamp phase moves. */
const SYSTEM_ACTORS = new Set(['factory-intake-route', 'factory-intake-route-again', 'factory-external-orchestrator']);
const SYSTEM_ACTOR_PREFIXES = ['intake-route:', 'gitlab:'];

function isPerson(actorId: string | undefined): actorId is string {
  return (
    isHumanActorId(actorId) &&
    !SYSTEM_ACTORS.has(actorId) &&
    !SYSTEM_ACTOR_PREFIXES.some(prefix => actorId.startsWith(prefix))
  );
}

/**
 * The person behind a work item's run: whoever last moved it between phases,
 * else its creator. Agent, rule, intake-route, provider-sync and
 * Factory-principal actors never count, so this returns `undefined` rather
 * than crediting automation.
 */
export function resolveWorkItemHumanUserId(item: Pick<BoardItemRow, 'stageHistory' | 'createdBy'>): string | undefined {
  for (let i = item.stageHistory.length - 1; i >= 0; i--) {
    const by = item.stageHistory[i]!.by;
    if (isPerson(by)) return by;
  }
  return isPerson(item.createdBy) ? item.createdBy : undefined;
}
