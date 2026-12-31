import { describe, expect, it } from 'vitest';

import { planKnowledgeSequenceItemUpserts } from '../sequences';
import type {
  KnowledgeSequenceItemReads,
  KnowledgeSequenceRecord,
  UpsertKnowledgeSequenceItemInput,
} from '../sequences';

const nothingStored: KnowledgeSequenceItemReads = {
  items: async () => [],
  children: async () => [],
  holders: async () => [],
  last: async () => null,
  nearest: async requests => requests.map(() => []),
};

describe('planKnowledgeSequenceItemUpserts', () => {
  it.each(['after', 'before'] as const)('bounds lookup work for distinct stored %s anchors', async side => {
    const sequence = { pageId: 'seq', orderBy: 'position' } as KnowledgeSequenceRecord;
    const count = 2_000;
    const seed = await planKnowledgeSequenceItemUpserts(
      sequence,
      Array.from({ length: count + 1 }, (_, i) => ({
        externalId: `anchor${i}`,
        position: ((i + 1) * 4).toString(36).padStart(6, '0') + '1',
        body: 'anchor',
        writtenBy: 'importer',
        resolvedSchema: null,
      })),
      nothingStored,
    );
    const stored = seed.results.map(result => result.item!);
    const byId = new Map(stored.map(item => [item.externalId, item]));
    const byPosition = new Map(stored.map((item, i) => [item.position, i]));
    let positionReads = 0;
    let nearestCalls = 0;
    const reads: KnowledgeSequenceItemReads = {
      ...nothingStored,
      items: async ids =>
        ids.flatMap(id => {
          const item = byId.get(id);
          return item ? [item] : [];
        }),
      nearest: async requests => {
        nearestCalls++;
        return requests.map(request => {
          const i = byPosition.get(request.position)!;
          const neighbour = stored[i + (request.side === 'after' ? 1 : -1)]!;
          return [
            {
              externalId: neighbour.externalId,
              get position() {
                positionReads++;
                return neighbour.position!;
              },
            },
          ];
        });
      },
    };
    const anchors = side === 'after' ? stored.slice(0, count) : stored.slice(1);
    const { results } = await planKnowledgeSequenceItemUpserts(
      sequence,
      anchors.map((anchor, i) => ({
        externalId: `new${i}`,
        [side]: anchor.externalId,
        body: 'new',
        writtenBy: 'importer',
        resolvedSchema: null,
      })),
      reads,
    );
    expect(results).toHaveLength(count);
    expect(results.map(result => result.status)).toEqual(Array(count).fill('created'));
    for (const [i, result] of results.entries()) {
      const anchor = anchors[i]!;
      const neighbour = stored[byPosition.get(anchor.position)! + (side === 'after' ? 1 : -1)]!;
      expect(result.item!.externalId).toBe(`new${i}`);
      expect(result.item!.position! > anchor.position!).toBe(side === 'after');
      expect(result.item!.position! < neighbour.position!).toBe(side === 'after');
    }
    expect(nearestCalls).toBe(1);
    expect(positionReads).toBeLessThan(count * 20);
  });
  // Placement once scanned every item the call had written, so 16,000 appends took seconds and
  // each doubling quadrupled the time. Keys are now indexed: the budget leaves a wide margin.
  it.each(['append', 'after'] as const)('plans 20,000 position %s writes without rescanning the batch', async shape => {
    const sequence = { pageId: 'seq', orderBy: 'position' } as KnowledgeSequenceRecord;
    const items: Omit<UpsertKnowledgeSequenceItemInput, 'sequenceId'>[] = Array.from({ length: 20_000 }, (_, i) => ({
      resolvedSchema: null,
      externalId: `i${i}`,
      body: 'x',
      writtenBy: 'importer',
      ...(shape === 'after' && i > 0 ? { after: `i${i - 1}` } : {}),
    }));
    const start = performance.now();
    const { results } = await planKnowledgeSequenceItemUpserts(sequence, items, nothingStored);
    expect(performance.now() - start).toBeLessThan(2_000);
    const keys = results.map(result => result.item!.position!);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(keys).size).toBe(keys.length);
  });
});
