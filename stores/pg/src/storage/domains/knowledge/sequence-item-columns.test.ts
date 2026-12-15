import type { KnowledgeSequencesStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_sequence_item_columns_${process.pid}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

const open = async () => {
  const store = new KnowledgePG({ pool, schemaName });
  await store.init();
  return store;
};
const host = { author: 'host' } as const;

it('adds the page, placement and stamp columns to a sequence item table from before them', async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  await open();
  // Back to the item table shape before page items, placement identity and stamps.
  for (const column of ['pageId', 'placementIdentity', 'stampScopeIds']) {
    await pool.query(`ALTER TABLE "${schemaName}".mastra_knowledge_sequence_items DROP COLUMN "${column}"`);
  }

  const store = await open();
  await open();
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
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  const before = await open();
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
  await pool.query(`ALTER TABLE "${schemaName}".mastra_knowledge_sequence_items DROP COLUMN "linkRevision"`);

  const sequences = (await open()).sequences as KnowledgeSequencesStorage;
  await open();
  const revision = async () =>
    (await sequences.getItemLinkRevisions({ sequenceId: page.id, itemIds: [item!.id] })).get(item!.id);
  expect(await revision()).toBe(0);
  const replace = (expectedLinkRevision: number) =>
    sequences.replaceItemLinks({ sequenceId: page.id, itemId: item!.id, expectedLinkRevision, bodyLinks: [] });
  expect(await replace(0)).toBe(true);
  expect(await revision()).toBe(1);
  expect(await replace(0)).toBe(false);
});
