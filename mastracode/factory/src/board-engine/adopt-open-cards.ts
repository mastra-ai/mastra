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
 * is left alone; the engine declines one whose run records it on the board and in the phase it's
 * in, so a second boot adopts nothing, and takes afresh one whose run recorded elsewhere. One
 * card's or project's error is logged and the walk goes on; an aborted walk adopts no further card.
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
  if (!engine.adopt) return result;
  const source = toBoardSource(boards);
  for (const project of await projects.listAll()) {
    if (signal?.aborted) break;
    const scope = { orgId: project.orgId, factoryProjectId: project.id };
    let open: Awaited<ReturnType<typeof workItems.listShared>>;
    try {
      const registry = await source.load(scope);
      open = (await workItems.listShared(scope)).filter(item => {
        const phase = item.stages.length === 1 ? item.stages[0] : undefined;
        const kind = phase ? registry.get(boardForWorkItem(item))?.phaseKind(phase) : undefined;
        if (kind && kind !== 'terminal') return true;
        result.skipped += 1;
        return false;
      });
    } catch (error) {
      // The next project's cards are still taken on; this one's are on the next boot.
      console.warn(
        `[factory] reading project ${project.id}'s cards to adopt failed: ${error instanceof Error ? error.message : error}`,
      );
      continue;
    }
    let next = 0;
    const adoptNext = async (): Promise<void> => {
      while (next < open.length && !signal?.aborted) {
        const item = open[next++]!;
        const card = { ...scope, workItemId: item.id };
        try {
          if (await engine.adopt!(card)) result.adopted += 1;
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
