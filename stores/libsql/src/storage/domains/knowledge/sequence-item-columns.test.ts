import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import type { KnowledgeSequencesStorage } from '@mastra/core/storage';
import { afterAll, expect, it } from 'vitest';

import { KnowledgeLibSQL } from './index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-sequence-item-columns-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const open = async (url: string) => {
  const store = new KnowledgeLibSQL({ url });
  await store.init();
  return store;
};
const host = { author: 'host' } as const;

it('adds the page, placement and stamp columns to a sequence item table from before them', async () => {
  const url = `file:${join(dir, 'upgrade.db')}`;
  await open(url);
  // Back to the item table shape before page items, placement identity and stamps.
  const raw = createClient({ url });
  // A table that old had no index or count triggers on stamps either; init builds them again after the columns.
  await raw.execute('DROP INDEX IF EXISTS idx_kseq_items_stamped');
  await raw.execute('DROP INDEX IF EXISTS idx_kseq_items_type');
  for (const trigger of ['insert', 'delete', 'update']) {
    await raw.execute(`DROP TRIGGER IF EXISTS trg_kseq_items_count_${trigger}`);
  }
  for (const column of ['pageId', 'placementIdentity', 'stampScopeIds']) {
    await raw.execute(`ALTER TABLE mastra_knowledge_sequence_items DROP COLUMN ${column}`);
  }
  raw.close();

  const store = await open(url);
  await open(url);
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance: host,
  });
  const { scope: eng } = await store.materializeScope({
    address: 'team:eng',
    declaration: 'team:$teamId',
    name: 'Eng',
    provenance: host,
  });
  const page = await store.createPage({ parentId: scope.id, name: 'Releases', provenance: host });
  const sequences = store.sequences as KnowledgeSequencesStorage;
  await sequences.markSequence({ pageId: page.id });
  for (const [externalId, stampScopeIds] of [
    ['open', undefined],
    ['eng', [eng.id]],
  ] as const) {
    await sequences.upsertItem({
      resolvedSchema: null,
      sequenceId: page.id,
      externalId,
      occurredAt: new Date(Date.UTC(2026, 10, 23, 12, externalId === 'open' ? 1 : 2)),
      body: `message ${externalId}`,
      writtenBy: 'importer:slack',
      ...(stampScopeIds ? { stampScopeIds: [...stampScopeIds] } : {}),
    });
  }

  const acme = { addresses: ['org:acme'], prefixes: [], children: [] };
  const engReader = { addresses: ['org:acme', 'team:eng'], prefixes: [], children: [] };
  const list = async (read: typeof acme) =>
    (await sequences.listItems({ sequenceId: page.id, read, limit: 10 })).items.map(item => item.externalId);
  expect(await list(acme)).toEqual(['open']);
  expect(await list(engReader)).toEqual(['eng', 'open']);
  const search = await sequences.searchItems({ sequenceIds: [page.id], query: 'message', read: acme, limit: 10 });
  expect(search.map(item => item.externalId)).toEqual(['open']);
});

it('adds the link revision column to a sequence item table from before it, at 0 for stored items', async () => {
  const url = `file:${join(dir, 'link-revision.db')}`;
  const before = await open(url);
  const { scope } = await before.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance: host,
  });
  const page = await before.createPage({ parentId: scope.id, name: 'Releases', provenance: host });
  const old = before.sequences as KnowledgeSequencesStorage;
  await old.markSequence({ pageId: page.id });
  const { item } = await old.upsertItem({
    resolvedSchema: null,
    sequenceId: page.id,
    externalId: 'm1',
    occurredAt: new Date(Date.UTC(2026, 10, 23, 12, 1)),
    body: 'see [[Runbook]]',
    writtenBy: 'importer:slack',
    bodyLinks: [{ ref: 'runbook', toPageId: null, count: 1 }],
  });
  const raw = createClient({ url });
  await raw.execute('ALTER TABLE mastra_knowledge_sequence_items DROP COLUMN linkRevision');
  raw.close();

  const sequences = (await open(url)).sequences as KnowledgeSequencesStorage;
  await open(url);
  const revision = async () =>
    (await sequences.getItemLinkRevisions({ sequenceId: page.id, itemIds: [item!.id] })).get(item!.id);
  expect(await revision()).toBe(0);
  const replace = (expectedLinkRevision: number) =>
    sequences.replaceItemLinks({ sequenceId: page.id, itemId: item!.id, expectedLinkRevision, bodyLinks: [] });
  expect(await replace(0)).toBe(true);
  expect(await revision()).toBe(1);
  expect(await replace(0)).toBe(false);
});
