import { KnowledgeInvalidCursorError } from '@internal/core/knowledge-compat';
import type { KnowledgeReadScope } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_notes_mentioning_plan_${process.pid}`;
const host = { author: 'host' } as const;
const readOf = (...addresses: string[]): KnowledgeReadScope => ({ addresses, prefixes: [], children: [] });

let store: KnowledgePG;
let ids: { org: string; team: string; other: string; target: string; quiet: string; secret: string };

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  store = new KnowledgePG({ pool, schemaName });
  await store.init();
  const org = (
    await store.materializeScope({ address: 'org:acme', declaration: 'org:$orgId', name: 'Acme', provenance: host })
  ).scope;
  const team = (
    await store.materializeScope({ address: 'team:a', declaration: 'team:$teamId', name: 'Team A', provenance: host })
  ).scope;
  const hidden = (
    await store.materializeScope({ address: 'team:b', declaration: 'team:$teamId', name: 'Team B', provenance: host })
  ).scope;
  const target = await store.createPage({ parentId: org.id, name: 'Target', provenance: host });
  const quiet = await store.createPage({ parentId: org.id, name: 'Quiet', provenance: host });
  const other = await store.createPage({ parentId: org.id, name: 'Other', provenance: host });
  const secret = await store.createPage({ parentId: hidden.id, name: 'Secret', provenance: host });
  ids = { org: org.id, team: team.id, other: other.id, target: target.id, quiet: quiet.id, secret: secret.id };

  // Many readable notes that mention nothing: the read must not walk them.
  for (let i = 0; i < 60; i++) {
    await store.addNote({
      pageId: other.id,
      text: `filler ${i}`,
      stampScopeIds: [org.id],
      mentions: [],
      provenance: host,
    });
  }
  // Notes mentioning the target, across visibility rules.
  for (let i = 0; i < 5; i++) {
    await store.addNote({
      pageId: other.id,
      text: `mention ${i}`,
      stampScopeIds: [org.id],
      mentions: [target.id],
      provenance: host,
    });
  }
  await store.addNote({
    pageId: other.id,
    text: 'team only',
    stampScopeIds: [team.id],
    mentions: [target.id],
    provenance: host,
  });
  await store.addNote({
    pageId: target.id,
    text: 'self mention',
    stampScopeIds: [org.id],
    mentions: [target.id],
    provenance: host,
  });
  await store.addNote({
    pageId: other.id,
    text: 'also mentions a hidden page',
    stampScopeIds: [org.id],
    mentions: [target.id, secret.id],
    provenance: host,
  });
  const removed = await store.addNote({
    pageId: other.id,
    text: 'removed',
    stampScopeIds: [org.id],
    mentions: [target.id],
    provenance: host,
  });
  await store.removeNote({ id: removed.id, deletedBy: 'host', provenance: host });
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

async function pageAll(pageId: string, read: KnowledgeReadScope, limit: number): Promise<string[]> {
  const texts: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listNotesMentioning({ pageId, read, cursor, limit });
    texts.push(...page.notes.map(note => note.text));
    cursor = page.nextCursor;
  } while (cursor);
  return texts;
}

it('lists the notes mentioning a page with visibility, self-exclusion, deletion and paging intact', async () => {
  const mentions = ['mention 4', 'mention 3', 'mention 2', 'mention 1', 'mention 0'];
  expect(await pageAll(ids.target, readOf('org:acme'), 2)).toEqual(mentions);
  expect(await pageAll(ids.target, readOf('org:acme', 'team:a'), 3)).toEqual(['team only', ...mentions]);
  expect(await pageAll(ids.target, readOf('org:acme', 'team:a', 'team:b'), 100)).toEqual([
    'also mentions a hidden page',
    'team only',
    ...mentions,
  ]);
  expect(await store.listNotesMentioning({ pageId: ids.quiet, read: readOf('org:acme') })).toEqual({ notes: [] });
  expect(await store.listNotesMentioning({ pageId: ids.target, read: readOf('team:b') })).toEqual({ notes: [] });
  await expect(
    store.listNotesMentioning({ pageId: ids.quiet, read: readOf('org:acme'), cursor: 'not-a-cursor' }),
  ).rejects.toBeInstanceOf(KnowledgeInvalidCursorError);
});

// A page read lists the notes mentioning it. Driving that from every readable note probes the
// mentions once per note, so the cost grows with the knowledge base instead of with the mentions.
it('reads only the mentioning notes, not every visible note', async () => {
  for (const pageId of [ids.target, ids.quiet]) {
    const query = vi.spyOn(pool, 'query');
    await store.listNotesMentioning({ pageId, read: readOf('org:acme', 'team:a'), limit: 100 });
    const calls = query.mock.calls.filter(
      ([text]) => typeof text === 'string' && text.includes('_knowledge_mentions') && !text.startsWith('EXPLAIN'),
    ) as unknown as [string, unknown[]][];
    query.mockRestore();
    expect(calls.length).toBeGreaterThan(0);

    let notesRead = 0;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      for (const [text, values] of calls) {
        const [{ 'QUERY PLAN': plan }] = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values)).rows;
        notesRead += notesRowsRead(plan[0].Plan);
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    // At most the notes that mention the page (9 for the target, the removed one included, none for the quiet page), never the 60+ fillers.
    expect(notesRead).toBeLessThanOrEqual(pageId === ids.target ? 9 : 0);
  }
});

type PlanNode = {
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
};

/** Rows the plan read from the notes table itself (aliased `n`, `vn`, ...), summed over loops. */
function notesRowsRead(node: PlanNode): number {
  let read = 0;
  if (node['Relation Name']?.endsWith('_knowledge_notes')) {
    const perLoop =
      (node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0);
    read += perLoop * (node['Actual Loops'] ?? 1);
  }
  for (const child of node.Plans ?? []) read += notesRowsRead(child);
  return read;
}
