import { describe, expect, it } from 'vitest';
import { createBoardRegistry, defineBoard } from '../boards/index.js';
import type { FactoryProject } from '../storage/domains/projects/base.js';
import type { Card } from '../storage/domains/work-items/base.js';
import { adoptOpenCards } from './adopt-open-cards.js';
import type { FactoryBoardEngine } from './engine.js';

const board = defineBoard({
  id: 'shop',
  name: 'Shop',
  initialPhase: 'queued',
  phases: {
    queued: { name: 'Queued', kind: 'resting', nextPhases: ['making'] },
    making: { name: 'Making', kind: 'working', runner: { context: 'maker', skill: 'make' }, nextPhases: ['shipped'] },
    shipped: { name: 'Shipped', kind: 'terminal' },
  },
});

const project = { id: 'fp-1', orgId: 'org-1' } as FactoryProject;
const cardIn = (id: string, stage: string) => ({ id, board: 'shop', stages: [stage] }) as unknown as Card;

function walk(cards: Card[], engine: Pick<FactoryBoardEngine, 'adopt' | 'holdsWhereTheyAre'>, signal?: AbortSignal) {
  return adoptOpenCards({
    engine: engine as FactoryBoardEngine,
    projects: { listAll: async () => [project] },
    workItems: { listShared: async () => cards },
    boards: createBoardRegistry({ boards: [board] }),
    ...(signal ? { signal } : {}),
  });
}

describe('adoptOpenCards', () => {
  it('adopts the open cards no board run holds where they are, leaving finished and held ones alone', async () => {
    const asked: string[] = [];
    // `a`'s run already holds it where it is, so the engine declines to take it on.
    const cards = [cardIn('a', 'queued'), cardIn('b', 'making'), cardIn('c', 'shipped'), cardIn('d', 'making')];
    const result = await walk(cards, {
      adopt: async card => {
        asked.push(card.workItemId);
        return card.workItemId !== 'a';
      },
    });
    expect(asked).toEqual(['a', 'b', 'd']);
    expect(result).toEqual({ adopted: 2, skipped: 2, failed: 0 });
  });

  it("goes on past a card whose adoption failed, and adopts no card once it's stopped", async () => {
    const stopped = new AbortController();
    const asked: string[] = [];
    const cards = Array.from({ length: 10 }, (_, index) => cardIn(`card-${index}`, 'making'));
    const result = await walk(
      cards,
      {
        adopt: async card => {
          asked.push(card.workItemId);
          if (card.workItemId === 'card-0') throw new Error('The database is away.');
          if (asked.length === 6) stopped.abort();
          return true;
        },
      },
      stopped.signal,
    );
    // The cards already being adopted when it stopped finish; none after them starts.
    expect(asked.length).toBeGreaterThanOrEqual(6);
    expect(asked.length).toBeLessThan(cards.length);
    expect(result).toEqual({ adopted: asked.length - 1, skipped: 0, failed: 1 });
  });

  it("goes on to the next project when one project's cards can't be read", async () => {
    const asked: string[] = [];
    const broken = { id: 'fp-broken', orgId: 'org-1' } as FactoryProject;
    const result = await adoptOpenCards({
      engine: {
        adopt: async card => {
          asked.push(`${card.factoryProjectId}/${card.workItemId}`);
          return true;
        },
      } as FactoryBoardEngine,
      projects: { listAll: async () => [broken, project] },
      workItems: {
        listShared: async scope => {
          if (scope.factoryProjectId === broken.id) throw new Error('The database is away.');
          return [cardIn('a', 'making')];
        },
      },
      boards: createBoardRegistry({ boards: [board] }),
    });
    expect(asked).toEqual(['fp-1/a']);
    expect(result).toEqual({ adopted: 1, skipped: 0, failed: 0 });
  });

  it('asks the engine of no card it says it already holds where it is', async () => {
    const asked: string[] = [];
    let reads = 0;
    const result = await walk([cardIn('a', 'queued'), cardIn('b', 'making'), cardIn('c', 'making')], {
      holdsWhereTheyAre: async () => {
        reads += 1;
        return card => card.id !== 'b';
      },
      adopt: async card => {
        asked.push(card.workItemId);
        return true;
      },
    });
    expect(reads).toBe(1);
    expect(asked).toEqual(['b']);
    expect(result).toEqual({ adopted: 1, skipped: 2, failed: 0 });
  });
});
