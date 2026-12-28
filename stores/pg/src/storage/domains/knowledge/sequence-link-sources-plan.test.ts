import type { KnowledgeSequencesStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_sequence_link_sources_plan_${process.pid}`;
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}_lock" CASCADE`);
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
  const target = await store.createPage({ parentId: scope.id, name: 'Target', provenance: host });
  const sequences = store.sequences as KnowledgeSequencesStorage;
  await sequences.markSequence({ pageId: page.id });
  // Only live items link a page, so each link row belongs to a stored item.
  const ids: string[] = [];
  for (const [externalId, ref] of [
    ['a', 'runbook'],
    ['b', 'runbook@i1'],
    ['c', 'postmortem'],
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
      bodyLinks: [{ ref, toPageId: externalId === 'c' ? target.id : null, count: 1 }],
    });
  }

  const query = vi.spyOn(pool, 'query');
  const sources = await sequences.listItemLinkSources({ refs: ['runbook'], toPageIds: [target.id], limit: 101 });
  const call = query.mock.calls.find(([text]) => typeof text === 'string' && text.includes('_item_links'));
  query.mockRestore();
  expect(sources).toEqual([
    { sequenceId: page.id, itemId: ids[0] },
    { sequenceId: page.id, itemId: ids[1] },
    { sequenceId: page.id, itemId: ids[2] },
  ]);

  const [text, values] = call as unknown as [string, unknown[]];
  const client = await pool.connect();
  let plan: string;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan = off');
    plan = (await client.query(`EXPLAIN ${text}`, values)).rows.map(row => row['QUERY PLAN']).join('\n');
  } finally {
    // A failed EXPLAIN must not hand the pool a connection still inside the aborted transaction.
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  expect(plan).toContain('mastra_knowledge_item_ref_prefix');
  expect(plan).toMatch(/Index Cond:.*left.*ref.* = /);
  expect(plan).toMatch(
    /(?:Index Scan|Index Only Scan|Bitmap Index Scan)[^\n]*mastra_knowledge_sequence_item_links_to(?:_from)?(?:\s|$)[^\n]*\n\s+Index Cond:.*"toPageId"/,
  );
  expect(plan).toMatch(/Index Cond:.*ref.*>=.*ref.*</);
});

it('serializes link replacement without a version against the sequence lock', async () => {
  const schema = `${schemaName}_lock`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const store = new KnowledgePG({ pool, schemaName: schema });
  await store.init();
  const { scope } = await store.materializeScope({
    address: 'org:locks',
    declaration: 'org:$orgId',
    name: 'Locks',
    provenance: host,
  });
  const page = await store.createPage({ parentId: scope.id, name: 'Log', provenance: host });
  const sequences = store.sequences as KnowledgeSequencesStorage;
  await sequences.markSequence({ pageId: page.id });
  const blocker = await pool.connect();
  let settled = false;
  let replacement: Promise<void> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query(`SELECT "pageId" FROM "${schema}".mastra_knowledge_sequences WHERE "pageId" = $1 FOR UPDATE`, [
      page.id,
    ]);
    replacement = sequences
      .replaceItemLinks({ sequenceId: page.id, itemId: 'a', bodyLinks: [{ ref: 'runbook', toPageId: null, count: 1 }] })
      .then(() => {
        settled = true;
      });
    await vi.waitFor(async () => {
      const waiting = await pool.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
        [`%${schema}%FOR UPDATE%`],
      );
      expect(settled || waiting.rowCount! > 0).toBe(true);
    });
    expect(settled).toBe(false);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await replacement;
  }
});
