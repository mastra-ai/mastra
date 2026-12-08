import { createClient } from '@libsql/client';
import type { KnowledgeSequencesStorage } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';

import { KnowledgeLibSQL } from '.';

it('looks up exact and item refs through indexes instead of scanning all item links', async () => {
  const client = createClient({ url: ':memory:' });
  try {
    const store = new KnowledgeLibSQL({ client });
    await store.init();
    const provenance = { author: 'host' } as const;
    const { scope } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    const page = await store.createPage({ parentId: scope.id, name: 'Releases', provenance });
    const sequences = store.sequences as KnowledgeSequencesStorage;
    await sequences.markSequence({ pageId: page.id });
    // Only live items link a page, so each link row belongs to a stored item.
    const ids: string[] = [];
    for (const [externalId, ref] of [
      ['a', 'runbook'],
      ['b', 'runbook@i1'],
      ['c', 'unrelated'],
    ] as const) {
      const { item } = await sequences.upsertItem({
        resolvedSchema: null,
        sequenceId: page.id,
        externalId,
        occurredAt: new Date(Date.UTC(2026, 0, 1, 0, ids.length)),
        body: `message ${externalId}`,
        writtenBy: 'importer:test',
      });
      ids.push(item.id);
      await sequences.replaceItemLinks({
        sequenceId: page.id,
        itemId: item.id,
        bodyLinks: [{ ref, toPageId: null, count: 1 }],
      });
    }
    const execute = vi.spyOn(client, 'execute');
    const sources = await sequences.listItemLinkSources({ refs: ['runbook'], toPageIds: ['p9'], limit: 101 });
    const call = execute.mock.calls.find(
      ([statement]) =>
        typeof statement === 'object' && statement.sql.includes('SELECT') && statement.sql.includes('_item_links'),
    );
    execute.mockRestore();
    expect(sources).toEqual([
      { sequenceId: page.id, itemId: ids[0] },
      { sequenceId: page.id, itemId: ids[1] },
    ]);
    expect(call).toBeDefined();
    const statement = call![0];
    if (typeof statement === 'string') throw new Error('Expected a parameterized lookup');
    const plan = (await client.execute({ ...statement, sql: `EXPLAIN QUERY PLAN ${statement.sql}` })).rows
      .map(row => String(row.detail))
      .join('\n');
    expect(plan).toContain('idx_kseq_item_links_by_ref (ref=?)');
    expect(plan).toContain('idx_kseq_item_links_by_ref (ref>? AND ref<?)');
    expect(plan).toContain('idx_kseq_item_links_to');
  } finally {
    client.close();
  }
});
