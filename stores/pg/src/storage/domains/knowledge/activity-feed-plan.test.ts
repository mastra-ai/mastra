import type { KnowledgeReadScope } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PoolAdapter } from '../../client';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { PG_KNOWLEDGE_PAGES_TABLES as T, PgKnowledgePages } from './pages';
import { initPgKnowledgePagesSchema } from './pages-schema';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const schemaName = `knowledge_activity_feed_plan_${process.pid}`;
const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const client = new PoolAdapter(pool);
const store = new PgKnowledgePages({
  client,
  schemaName,
  bounds: async () => ({
    assertKnowledgePageDescriptionWithinBound: () => {},
    assertKnowledgeNoteTextWithinBound: () => {},
  }),
});
const t = (name: string) => `"${schemaName}"."${name}"`;
const only = (...addresses: string[]): KnowledgeReadScope => ({ addresses, prefixes: [], children: [] });

const PAGES = 6_000;
const EVENTS = 12_000;

/**
 * One scope (`team:big`) holds most pages, next to many small ones, so the average scope looks tiny
 * to the planner. A third of the events are about notes. Every tenth note is stamped with a second
 * scope or mentions a page in another one, so who can see it differs from who can see its page.
 */
beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  await initPgKnowledgePagesSchema(client, schemaName);
  for (const table of [T.pages, T.notes, T.stamps, T.mentions, T.activity]) {
    await pool.query(`ALTER TABLE ${t(table)} SET (autovacuum_enabled = false)`);
  }
  const columns = `"id","scopeId","isScope","address","declaration","parentId","position","name","canonicalName","depth","version","createdBy","updatedBy","createdAt","updatedAt"`;
  const scope = (id: string, address: string, declaration: string, parent = 'NULL') =>
    `SELECT ${id}, ${id}, true, ${address}, ${declaration}, ${parent}, ${id}, ${id}, ${id}, 0, 1, '{}'::jsonb, '{}'::jsonb, now(), now()`;
  await pool.query(`INSERT INTO ${t(T.pages)} (${columns})
    ${scope(`'big'`, `'team:big'`, `'team:$name'`)}
    UNION ALL ${scope(`'empty'`, `'team:empty'`, `'team:$name'`)}
    UNION ALL ${scope(`'child'`, `'topic:child'`, `'topic:$name'`, `'big'`)}
    UNION ALL ${scope(`'s' || i`, `'team:small' || i`, `'team:$name'`)} FROM generate_series(1, 90) i`);
  await pool.query(`INSERT INTO ${t(T.pages)} (${columns})
    SELECT 'p' || i, x.s, false, NULL, NULL, x.s, 'p' || i, 'p' || i, 'p' || i, 1, 1, '{}', '{}', now(), now()
    FROM generate_series(1, ${PAGES}) i,
    LATERAL (SELECT CASE WHEN i % 10 < 8 THEN 'big' WHEN i % 100 = 9 THEN 'child' ELSE 's' || (1 + i % 90) END AS s) x`);
  await pool.query(`INSERT INTO ${t(T.notes)} ("id","pageId","text","provenance","version","createdAt","updatedAt")
    SELECT 'n' || i, 'p' || (1 + i * 7 % ${PAGES}), 'note', '{}', 1, now(), now() FROM generate_series(1, ${PAGES}) i`);
  await pool.query(`INSERT INTO ${t(T.stamps)} ("noteId","scopeId")
    SELECT n."id", CASE WHEN n.i % 10 = 0 THEN 's1' ELSE p."scopeId" END
    FROM (SELECT "id", "pageId", substr("id", 2)::int AS i FROM ${t(T.notes)}) n JOIN ${t(T.pages)} p ON p."id" = n."pageId"`);
  await pool.query(`INSERT INTO ${t(T.mentions)} ("noteId","pageId")
    SELECT 'n' || i, 'p' || (1 + i * 13 % ${PAGES}) FROM generate_series(1, ${PAGES}, 10) i`);
  // Several transactions, so the feed's order is not only its sequence numbers.
  for (let batch = 0; batch < 6; batch++) {
    await pool.query(`INSERT INTO ${t(T.activity)} ("id","action","scopeId","pageId","noteId","provenance","createdAt")
      SELECT 'e' || lpad(i::text, 8, '0'), CASE WHEN n."id" IS NULL THEN 'page-updated' ELSE 'note-added' END,
        p."scopeId", p."id", n."id", '{"author":"host"}', '2026-01-01'::timestamptz + i * interval '1 second'
      FROM generate_series(${(batch * EVENTS) / 6 + 1}, ${((batch + 1) * EVENTS) / 6}) i
      LEFT JOIN ${t(T.notes)} n ON i % 3 = 0 AND n."id" = 'n' || (1 + i % ${PAGES})
      JOIN ${t(T.pages)} p ON p."id" = COALESCE(n."pageId", 'p' || (1 + i * 11 % ${PAGES}))
      ORDER BY i`);
  }
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
  await pool.end();
});

/** Blocks PostgreSQL touches to run the query `read` sends: the same on a fast or a slow machine. */
async function blocksRead(read: () => Promise<unknown>): Promise<number> {
  const query = vi.spyOn(pool, 'query');
  let call: unknown[] | undefined;
  try {
    await read();
    call = query.mock.calls.find(([text]) => typeof text === 'string' && text.includes('"feedIncarnation"'));
  } finally {
    query.mockRestore();
  }
  const [text, values] = call as [string, unknown[]];
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values);
  const plan = rows[0]['QUERY PLAN'][0].Plan;
  return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
}

const position = async (behind: number) =>
  (
    await store.listPageActivity({
      read: 'all',
      order: 'asc',
      limit: 1,
      since: new Date(Date.UTC(2026, 0, 1) + (EVENTS - behind) * 1000),
    })
  ).events[0]!.position!;

const inJanuary = (second: number) => new Date(Date.UTC(2026, 0, 1) + second * 1000);

describe('oldest-first activity in a scope that holds most pages', () => {
  // No statistics is what a table has between a large import and its first ANALYZE.
  describe.each(['missing', 'fresh'])('with %s table statistics', statistics => {
    beforeAll(async () => {
      if (statistics === 'fresh')
        await pool.query(`ANALYZE ${[T.pages, T.notes, T.stamps, T.mentions, T.activity].map(t).join(', ')}`);
    });

    it.each([EVENTS - 1, 6_000, 1_000])('reads only the events it returns, %i events behind', async behind => {
      const after = await position(behind);
      // A page of 25 events needs a few hundred blocks; reading the whole scope takes tens of thousands.
      expect(
        await blocksRead(() => store.listPageActivity({ read: only('team:big'), order: 'asc', limit: 25, after })),
      ).toBeLessThan(1_500);
    });

    it.each([
      ['from a time long ago', { since: inJanuary(1_000) }],
      ['from a recent time', { since: inJanuary(EVENTS - 100) }],
      ['between two times', { since: inJanuary(2_000), until: inJanuary(8_000) }],
    ])('reads only the feed up to the events it returns, %s', async (_name, dates) => {
      expect(
        await blocksRead(() => store.listPageActivity({ read: only('team:big'), order: 'asc', limit: 25, ...dates })),
      ).toBeLessThan(1_500);
    });

    it('finds the newest position without reading the whole scope', async () => {
      expect(await blocksRead(() => store.getPageActivityBoundary({ read: only('team:big') }))).toBeLessThan(1_500);
    });
  });
});

// Newest first runs a different query, so it is an independent answer to which events a reader may see.
describe('oldest-first activity returns what newest-first does', () => {
  it.each<[string, { read: KnowledgeReadScope; scopeId?: string; pageId?: string; since?: Date; until?: Date }]>([
    ['every scope', { read: 'all' }],
    ['one large scope', { read: only('team:big') }],
    ['one small scope', { read: only('team:small1') }],
    ['two scopes', { read: only('team:big', 'team:small1') }],
    ['a scope without events', { read: only('team:empty') }],
    ['no scope', { read: only() }],
    [
      'a prefix',
      { read: { addresses: [], prefixes: [{ declaration: 'team:$name', prefix: 'team:small1' }], children: [] } },
    ],
    [
      'child scopes',
      { read: { addresses: [], prefixes: [], children: [{ declaration: 'topic:$name', parentId: 'big' }] } },
    ],
    ['one of the readable scopes', { read: only('team:big', 'team:small1'), scopeId: 's1' }],
    ['a scope outside the read', { read: only('team:big'), scopeId: 's1' }],
    ['one of every scope', { read: 'all', scopeId: 's1' }],
    ['one page', { read: only('team:big'), pageId: 'p12' }],
    ['a page outside the read', { read: only('team:small1'), pageId: 'p12' }],
    ['a date range', { read: only('team:big'), since: inJanuary(3_000), until: inJanuary(5_000) }],
  ])('for %s', async (_name, input) => {
    const oldest = [];
    let after: string | undefined;
    for (;;) {
      const page = await store.listPageActivity({ ...input, order: 'asc', limit: 100, after });
      oldest.push(...page.events);
      after = page.events.at(-1)?.position ?? after;
      if (!page.nextCursor) break;
    }
    const newest = [];
    let cursor: string | undefined;
    do {
      const page = await store.listPageActivity({ ...input, limit: 100, cursor });
      newest.push(...page.events);
      cursor = page.nextCursor;
    } while (cursor);
    expect(oldest.map(({ position: _, ...event }) => event)).toEqual(newest.reverse());
    if (!input.scopeId && !input.pageId && !input.since) {
      expect(await store.getPageActivityBoundary({ read: input.read })).toBe(oldest.at(-1)?.position);
    }
  });

  it('hides a note from a reader who cannot see every scope it is about', async () => {
    const seen = async (read: KnowledgeReadScope) => {
      const ids = new Set<string>();
      let after: string | undefined;
      for (;;) {
        const page = await store.listPageActivity({ read, order: 'asc', limit: 100, after });
        for (const event of page.events) if (event.noteId) ids.add(event.noteId);
        after = page.events.at(-1)?.position ?? after;
        if (!page.nextCursor) return ids;
      }
    };
    const [all, big] = [await seen('all'), await seen(only('team:big'))];
    const hidden = await pool.query(`SELECT n."id" FROM ${t(T.notes)} n JOIN ${t(T.pages)} p ON p."id" = n."pageId"
      WHERE p."scopeId" = 'big' AND (EXISTS (SELECT 1 FROM ${t(T.stamps)} s WHERE s."noteId" = n."id" AND s."scopeId" <> 'big')
        OR EXISTS (SELECT 1 FROM ${t(T.mentions)} m JOIN ${t(T.pages)} mp ON mp."id" = m."pageId" WHERE m."noteId" = n."id" AND mp."scopeId" <> 'big'))`);
    const ids = hidden.rows.map(row => row.id as string).filter(id => all.has(id));
    expect(ids.length).toBeGreaterThan(50);
    expect(ids.filter(id => big.has(id))).toEqual([]);
  });
});
