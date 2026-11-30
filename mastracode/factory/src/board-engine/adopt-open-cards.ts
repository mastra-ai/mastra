import { boardForWorkItem } from '../boards/index.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { FactoryBoardEngine, FactoryBoardEngineContext } from './engine.js';

/** Cards adopted at once: each reads a few rows and resumes its run once. */
const ADOPT_CONCURRENCY = 4;

export interface AdoptOpenCardsResult {
  adopted: number;
  /** Cards already on a run of their own, or finished. */
  skipped: number;
  failed: number;
}

/**
 * Puts every open card no board run holds yet on one, in the state it is in: the cards a
 * deployment filed under another engine before switching to this one. A card in a terminal phase
 * is left alone, as is one whose run records it in the phase it's in, so a second boot adopts
 * nothing; a run that recorded another phase was left by an earlier switch, and adopts it afresh. One
 * card's error is logged and the walk goes on; an aborted walk adopts no further card.
 */
export async function adoptOpenCards({
  engine,
  projects,
  workItems,
  boards,
  signal,
}: {
  engine: FactoryBoardEngine;
  projects: { listAll(): Promise<FactoryProject[]> };
  workItems: Pick<WorkItemsStorage, 'listShared'>;
  boards: FactoryBoardEngineContext['boards'];
  signal?: AbortSignal;
}): Promise<AdoptOpenCardsResult> {
  const result: AdoptOpenCardsResult = { adopted: 0, skipped: 0, failed: 0 };
  if (!engine.adopt || !engine.describe) return result;
  const source = toBoardSource(boards);
  for (const project of await projects.listAll()) {
    if (signal?.aborted) break;
    const scope = { orgId: project.orgId, factoryProjectId: project.id };
    const registry = await source.load(scope);
    const open = (await workItems.listShared(scope)).filter(item => {
      const phase = item.stages.length === 1 ? item.stages[0] : undefined;
      const kind = phase ? registry.get(boardForWorkItem(item))?.phaseKind(phase) : undefined;
      if (kind && kind !== 'terminal') return true;
      result.skipped += 1;
      return false;
    });
    let next = 0;
    const adoptNext = async (): Promise<void> => {
      while (next < open.length && !signal?.aborted) {
        const item = open[next++]!;
        const card = { ...scope, workItemId: item.id };
        try {
          if ((await engine.describe!(card))?.phase === item.stages[0]) result.skipped += 1;
          else if (await engine.adopt!(card)) result.adopted += 1;
          else result.skipped += 1;
        } catch (error) {
          result.failed += 1;
          console.warn(
            `[factory] adopting card ${item.id} onto its board run failed: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(ADOPT_CONCURRENCY, open.length) }, adoptNext));
  }
  return result;
}
