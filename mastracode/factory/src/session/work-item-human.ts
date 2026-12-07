import { isHumanActorId } from '@internal/factory-contract';
import type { BoardItemRow } from '../storage/domains/work-items/base.js';

/**
 * The person behind a work item's run: whoever last moved it between phases,
 * else its creator. Agent, rule, GitHub-sync and Factory-principal actors
 * never count, so this returns `undefined` rather than crediting automation.
 */
export function resolveWorkItemHumanUserId(item: Pick<BoardItemRow, 'stageHistory' | 'createdBy'>): string | undefined {
  for (let i = item.stageHistory.length - 1; i >= 0; i--) {
    const by = item.stageHistory[i]!.by;
    if (isHumanActorId(by)) return by;
  }
  return isHumanActorId(item.createdBy) ? item.createdBy : undefined;
}
