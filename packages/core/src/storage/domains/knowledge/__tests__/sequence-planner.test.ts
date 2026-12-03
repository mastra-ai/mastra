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
