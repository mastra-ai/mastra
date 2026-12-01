import { boardForWorkItem } from '../boards/index.js';
import { toBoardSource } from '../boards/project-boards.js';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import type { Card, CardPlacement, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { FactoryBoardEngine, FactoryBoardEngineContext } from './engine.js';

/** Cards adopted at once: each reads a few rows and resumes its run once. */
const ADOPT_CONCURRENCY = 4;

export interface AdoptOpenCardsResult {
  adopted: number;
  /** Cards already held where they are, or finished. */
  skipped: number;
  failed: number;
}

/**
 * Puts every open card no board run holds yet on one, in the state it is in: the cards a
 * deployment filed under another engine before switching to this one. A card in a terminal phase
 * is left alone, and so is one whose run records it on its board and in its phase in this board
 * engine era: a walk again adopts only cards that moved, or were filed, without this engine. One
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
  workItems: Pick<WorkItemsStorage, 'listShared'> & Partial<Pick<WorkItemsStorage, 'listPlacements'>>;
  boards: FactoryBoardEngineContext['boards'];
  signal?: AbortSignal;
}): Promise<AdoptOpenCardsResult> {
  const result: AdoptOpenCardsResult = { adopted: 0, skipped: 0, failed: 0 };
  if (!engine.adopt) return result;
  const source = toBoardSource(boards);
  // One read of every card's run, so a card already held costs no read of its own.
  const held = (await engine.holdsWhereTheyAre?.()) ?? (() => false);
  // And one of where every card sits, so a project whose cards are all held costs no read of its own.
  const placed = new Map<string, CardPlacement[]>();
  const placements = await workItems.listPlacements?.();
  for (const card of placements ?? []) {
    const key = `${card.orgId}\0${card.factoryProjectId}`;
    const project = placed.get(key);
    if (project) project.push(card);
    else placed.set(key, [card]);
  }
  for (const project of await projects.listAll()) {
    if (signal?.aborted) break;
    const scope = { orgId: project.orgId, factoryProjectId: project.id };
    let open: readonly Pick<Card, 'id' | 'board' | 'stages'>[];
    try {
      let cards: readonly Pick<Card, 'id' | 'board' | 'stages'>[] | undefined;
      if (placements) {
        const stored = placed.get(`${project.orgId}\0${project.id}`) ?? [];
        // A card stored the retired Review board's way is read the way the board shows it.
        if (!stored.some(card => card.storedAsLegacy)) cards = stored;
      }
      cards ??= await workItems.listShared(scope);
      if (cards.every(held)) {
        result.skipped += cards.length;
        continue;
      }
      const registry = await source.load(scope);
      open = cards.filter(item => {
        const phase = item.stages.length === 1 ? item.stages[0] : undefined;
        const kind = phase ? registry.get(boardForWorkItem(item))?.phaseKind(phase) : undefined;
        if (kind && kind !== 'terminal' && !held(item)) return true;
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
