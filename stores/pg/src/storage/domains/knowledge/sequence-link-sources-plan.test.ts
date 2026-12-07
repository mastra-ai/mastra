import type { KnowledgeSequencesStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from '.';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_sequence_link_sources_plan_${process.pid}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

const host = { author: 'host' } as const;

// A page create or rename asks for the items linking it by ref, by `<name>@<item>` ref and by target page.
// Each must be an index lookup: an OR across them reads every item link row in the table.
it('finds the items linking a page through the ref and target indexes', async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  const store = new KnowledgePG({ pool, schemaName });
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance: host,
  });
  const page = await store.createPage({ parentId: scope.id, name: 'Releases', provenance: host });
  const sequences = store.sequences as KnowledgeSequencesStorage;
  await sequences.markSequence({ pageId: page.id });
  for (const [itemId, ref] of [
    ['a', 'runbook'],
    ['b', 'runbook@i1'],
    ['c', 'postmortem'],
  ]) {
    await sequences.replaceItemLinks({ sequenceId: page.id, itemId, bodyLinks: [{ ref, toPageId: null, count: 1 }] });
  }

  const query = vi.spyOn(pool, 'query');
  const sources = await sequences.listItemLinkSources({ refs: ['runbook'], toPageIds: ['p9'], limit: 101 });
  const call = query.mock.calls.find(([text]) => typeof text === 'string' && text.includes('_item_links'));
  query.mockRestore();
  expect(sources).toEqual([
    { sequenceId: page.id, itemId: 'a' },
    { sequenceId: page.id, itemId: 'b' },
  ]);

  const [text, values] = call as unknown as [string, unknown[]];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    const plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map(row => row['QUERY PLAN']).join('\n');
    await client.query('ROLLBACK');
    expect(plan).toContain('mastra_knowledge_sequence_item_links_by_ref_c');
    expect(plan).toContain('mastra_knowledge_sequence_item_links_to');
  } finally {
    client.release();
  }
});
