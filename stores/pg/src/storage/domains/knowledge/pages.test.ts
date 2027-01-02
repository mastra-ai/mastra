import {
  KnowledgeConflictError,
  KnowledgePageKeyConflictError,
  KnowledgeMoveTooLargeError,
  KnowledgePageDepthError,
  KnowledgePageHasChildrenError,
  MAX_KNOWLEDGE_MOVE_PAGES,
} from '@mastra/core/storage';
import type { KnowledgeReadScope } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PoolAdapter } from '../../client';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { PgKnowledgePages } from './pages';
import { initPgKnowledgePagesSchema, PgKnowledgeResetRequiredError, resetPgKnowledgePagesSchema } from './pages-schema';
import { pgKnowledgeSequencesDDL } from './sequences';

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_pages_test';
const provenance = { author: 'agent:test' };

const pool = new Pool({ connectionString });
const client = new PoolAdapter(pool);
const store = new PgKnowledgePages({
  client,
  schemaName,
  bounds: async () => ({
    assertKnowledgePageDescriptionWithinBound: () => {},
    assertKnowledgeNoteTextWithinBound: () => {},
  }),
});

const readOf = (...addresses: string[]): KnowledgeReadScope => ({ addresses, prefixes: [], children: [] });

describe('PgKnowledgePages (schema 4)', () => {
  beforeAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    await initPgKnowledgePagesSchema(client, schemaName);
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await pool.end();
  });

  it('materializes scopes idempotently and reports parent conflicts', async () => {
    const org = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
      children: [{ address: 'org:acme/internal', declaration: 'org:$orgId/internal', name: 'Internal' }],
      pages: [{ key: 'policy', name: 'Policy' }],
    });
    expect(org.created).toBe(true);
    expect(org.scope.scopeId).toBe(org.scope.id);
    const again = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    expect(again.created).toBe(false);
    expect(again.parentConflict).toBeUndefined();
    const children = await store.listChildScopes({ parentId: org.scope.id });
    expect(children.pages.map(page => page.address)).toEqual(['org:acme/internal']);
    expect(await store.getPageByPath({ scopeId: org.scope.id, path: ['policy'], read: 'all' })).not.toBeNull();
  });

  it('filters reads by scope before ordering and cursors', async () => {
    const a = (await store.materializeScope({ address: 'team:a', declaration: 'team:$t', name: 'A', provenance }))
      .scope;
    const b = (await store.materializeScope({ address: 'team:b', declaration: 'team:$t', name: 'B', provenance }))
      .scope;
    for (const [scope, names] of [
      [a, ['p1', 'p3', 'p5']],
      [b, ['p2', 'p4', 'p6']],
    ] as const) {
      for (const name of names) await store.createPage({ parentId: scope.id, name, provenance });
    }
    const first = await store.listPages({ read: readOf('team:a'), scopeId: undefined, limit: 2, namePrefix: 'p' });
    expect(first.pages.map(page => page.name)).toEqual(['p1', 'p3']);
    const second = await store.listPages({ read: readOf('team:a'), limit: 2, cursor: first.nextCursor });
    expect(second.pages.map(page => page.name)).toEqual(['p5']);
    expect(second.nextCursor).toBeUndefined();

    const hidden = await store.getPage({
      id: (await store.listPages({ read: readOf('team:b') })).pages[0]!.id,
      read: readOf('team:a'),
    });
    expect(hidden).toBeNull();

    const prefixed = await store.listPages({
      read: { addresses: [], prefixes: [{ declaration: 'team:$t', prefix: 'team:' }], children: [] },
      namePrefix: 'p',
    });
    expect(prefixed.pages.length).toBe(6);
    const wrongCase = await store.listPages({
      read: { addresses: [], prefixes: [{ declaration: 'team:$t', prefix: 'TEAM:' }], children: [] },
    });
    expect(wrongCase.pages).toEqual([]);
  });

  it('handles a 20k-address frontier without per-address parameters', async () => {
    const many = Array.from({ length: 20000 }, (_, index) => `bulk:${index}`);
    const read = { addresses: [...many, 'team:a'], prefixes: [], children: [] };
    const result = await store.listPages({ read, namePrefix: 'p' });
    expect(result.pages.map(page => page.name)).toEqual(['p1', 'p3', 'p5']);
  });

  it('hides notes unless a stamp and every mentioned page scope are readable', async () => {
    const a = (await store.getScopesByAddress(['team:a']))[0]!;
    const b = (await store.getScopesByAddress(['team:b']))[0]!;
    const pageA = (await store.listPages({ read: readOf('team:a') })).pages[0]!;
    const pageB = (await store.listPages({ read: readOf('team:b') })).pages[0]!;
    const note = await store.addNote({
      pageId: pageA.id,
      text: 'mentions b',
      stampScopeIds: [a.id],
      mentions: [pageB.id],
      provenance,
    });
    expect((await store.listNotes({ pageId: pageA.id, read: readOf('team:a') })).notes).toEqual([]);
    expect(
      (await store.listNotes({ pageId: pageA.id, read: readOf('team:a', 'team:b') })).notes.map(n => n.id),
    ).toEqual([note.id]);
    expect((await store.listNotesMentioning({ pageId: pageB.id, read: readOf('team:a', 'team:b') })).notes.length).toBe(
      1,
    );

    const plain = await store.addNote({
      pageId: pageA.id,
      text: 'plain',
      stampScopeIds: [a.id, b.id],
      mentions: [],
      provenance,
    });
    expect((await store.listNotes({ pageId: pageA.id, read: readOf('team:a') })).notes.map(n => n.id)).toEqual([
      plain.id,
    ]);
    const restamped = await store.restampNote({ id: plain.id, expectedVersion: 1, stampScopeIds: [b.id], provenance });
    expect(restamped.stampScopeIds).toEqual([b.id]);
    expect((await store.listNotes({ pageId: pageA.id, read: readOf('team:a') })).notes).toEqual([]);
    await expect(
      store.restampNote({ id: plain.id, expectedVersion: 1, stampScopeIds: [a.id], provenance }),
    ).rejects.toBeInstanceOf(KnowledgeConflictError);
  });

  it('moves a subtree across scopes, taking visibility with it', async () => {
    const a = (await store.getScopesByAddress(['team:a']))[0]!;
    const b = (await store.getScopesByAddress(['team:b']))[0]!;
    const parent = await store.createPage({ parentId: a.id, name: 'tree', provenance });
    const child = await store.createPage({ parentId: parent.id, name: 'leaf', provenance });
    const moved = await store.movePage({ id: parent.id, expectedVersion: 1, parentId: b.id, provenance });
    expect(moved.scopeId).toBe(b.id);
    expect(await store.getPage({ id: child.id, read: readOf('team:a') })).toBeNull();
    expect((await store.getPage({ id: child.id, read: readOf('team:b') }))?.scopeId).toBe(b.id);
    await expect(
      store.movePage({ id: parent.id, expectedVersion: moved.version, parentId: child.id, provenance }),
    ).rejects.toThrow();
    const activity = await store.listPageActivity({ read: readOf('team:a'), pageId: parent.id });
    expect(activity.events).toEqual([]);
    expect(
      (await store.listPageActivity({ read: readOf('team:b'), pageId: parent.id })).events.map(e => e.action),
    ).toEqual(['page-moved', 'page-created']);
  });

  it('refuses depth overflow, oversize moves and deleting a page with children', async () => {
    const c = (await store.materializeScope({ address: 'team:c', declaration: 'team:$t', name: 'C', provenance }))
      .scope;
    let parent = c.id;
    for (let level = 1; level <= 10; level++)
      parent = (await store.createPage({ parentId: parent, name: `d${level}`, provenance })).id;
    await expect(store.createPage({ parentId: parent, name: 'd11', provenance })).rejects.toBeInstanceOf(
      KnowledgePageDepthError,
    );

    const big = await store.createPage({ parentId: c.id, name: 'big', provenance });
    await client.query(
      `INSERT INTO "${schemaName}"."mastra_knowledge_pages" ("id","scopeId","parentId","isScope","position","name","canonicalName","depth","version","createdBy","updatedBy","createdAt","updatedAt")
       SELECT 'bulk-' || g, $1, $2, FALSE, 'm', 'bulk' || g, 'bulk' || g, 2, 1, '{"author":"x"}', '{"author":"x"}', now(), now() FROM generate_series(1, ${MAX_KNOWLEDGE_MOVE_PAGES}) g`,
      [c.id, big.id],
    );
    const other = (await store.materializeScope({ address: 'team:d', declaration: 'team:$t', name: 'D', provenance }))
      .scope;
    await expect(
      store.movePage({ id: big.id, expectedVersion: 1, parentId: other.id, provenance }),
    ).rejects.toBeInstanceOf(KnowledgeMoveTooLargeError);
    await expect(store.deletePage({ id: big.id, expectedVersion: 1, deletedBy: 'agent:test' })).rejects.toBeInstanceOf(
      KnowledgePageHasChildrenError,
    );
  });

  it('merges pages: notes, mentions, children and pins move to the target', async () => {
    const e = (await store.materializeScope({ address: 'team:e', declaration: 'team:$t', name: 'E', provenance }))
      .scope;
    const source = await store.createPage({ parentId: e.id, name: 'src', provenance });
    const target = await store.createPage({ parentId: e.id, name: 'tgt', provenance });
    const kid = await store.createPage({ parentId: source.id, name: 'kid', provenance });
    const note = await store.addNote({
      pageId: source.id,
      text: 'hello',
      stampScopeIds: [e.id],
      mentions: [],
      provenance,
    });
    const mentioner = await store.addNote({
      pageId: target.id,
      text: 'see src',
      stampScopeIds: [e.id],
      mentions: [source.id],
      provenance,
    });
    await store.addPinAudience({ pageId: source.id, audience: ['team:e'], createdBy: 'agent:test' });
    const merged = await store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: target.id, provenance });
    expect(merged.id).toBe(target.id);
    const read = readOf('team:e');
    expect((await store.getPage({ id: source.id, read }))?.mergedInto).toBe(target.id);
    expect((await store.getPage({ id: kid.id, read }))?.parentId).toBe(target.id);
    expect((await store.getNote({ id: note.id, read }))?.pageId).toBe(target.id);
    expect((await store.getNote({ id: mentioner.id, read }))?.mentions).toEqual([target.id]);
    const pins = await store.listPins({ audience: ['team:e'], read });
    expect(pins.pins.map(pin => pin.pageId)).toEqual([target.id]);
    const removed = await store.removePinAudience({ pageId: target.id, audience: ['team:e'], removedBy: 'agent:test' });
    expect(removed).toBeNull();
  });

  it('skips both frequency scans only for a single parsed search word', async () => {
    const queries = vi.spyOn(client, 'query');
    try {
      for (const [query, count] of [
        ['zebra', 2],
        ['Zebra zebra', 2],
        ['zebra crossing', 4],
      ] as const) {
        queries.mockClear();
        await store.searchPages({ query, read: 'all' });
        expect(queries).toHaveBeenCalledTimes(count);
      }
    } finally {
      queries.mockRestore();
    }
  });

  it('tests the body and note text once for one literal without changing special matches', async () => {
    const { scope } = await store.materializeScope({
      address: 'team:literal',
      declaration: 'team:$t',
      name: 'Literal',
      provenance,
    });
    const page = await store.createPage({
      parentId: scope.id,
      name: 'Hit',
      body: 'Zebra Kite İ a.b a_b a%b a\\b',
      provenance,
    });
    await store.createPage({ parentId: scope.id, name: 'axb', body: '', provenance });
    const search = (query: string) => store.searchPages({ query, read: readOf('team:literal') });
    const queries = vi.spyOn(client, 'query');
    try {
      expect((await search('ZEBRA zebra')).map(hit => hit.page.id)).toEqual([page.id]);
      const sql = queries.mock.calls.map(([text]) => text).join('\n');
      for (const field of ['p."body"', 'n."text"']) {
        expect(sql.split(field)).toHaveLength(2);
        expect(sql).toContain(`lower(COALESCE(${field}, '') COLLATE "C") LIKE`);
      }
    } finally {
      queries.mockRestore();
    }
    for (const query of ['kite', 'i', 'a.b', 'a_b', 'a%b', 'a\\b']) {
      expect((await search(query)).map(hit => hit.page.id)).toEqual([page.id]);
    }
  });

  it('folds a broad multi-word page body once per scan without changing access or field scores', async () => {
    const make = async (address: string) =>
      (await store.materializeScope({ address, declaration: 'team:$t', name: address, provenance })).scope;
    const home = await make('team:broad');
    const other = await make('team:private');
    const add = (parentId: string, name: string, body: string) =>
      store.createPage({ parentId, name, body, provenance });
    const title = await add(home.id, 'Keep', 'shared data');
    const body = await add(home.id, 'Details', 'shared Keep data');
    const partial = await add(home.id, 'Other', 'shared');
    await add(other.id, 'shared keep data', 'shared');
    const queries = vi.spyOn(client, 'query');
    try {
      const hits = await store.searchPages({ query: 'shared keep data', read: readOf('team:broad') });
      expect(hits.map(hit => hit.page.id)).toEqual([title.id, body.id, partial.id]);
      const ranking = queries.mock.calls.find(([text]) => String(text).includes('"searchTier"'));
      expect(String(ranking?.[0]).split('p."body"')).toHaveLength(2);
      // Fetch full rows only after ranking and limiting the readable IDs.
      expect(String(ranking?.[0])).toMatch(/LIMIT \d+\) winners JOIN/);
      expect(String(ranking?.[0])).not.toContain('p AS original');
    } finally {
      queries.mockRestore();
    }
  });

  it('orders title-only, tied body and note-only hits for a single word', async () => {
    const { scope } = await store.materializeScope({
      address: 'team:order',
      declaration: 'team:$t',
      name: 'Order',
      provenance,
    });
    const page = (name: string, body: string) => store.createPage({ parentId: scope.id, name, body, provenance });
    const title = await page('Quasar report', '');
    const first = await page('First', 'quasar');
    const second = await page('Second', 'quasar');
    const parent = await page('Discussion', '');
    const note = await store.addNote({
      pageId: parent.id,
      text: 'quasar',
      stampScopeIds: [scope.id],
      mentions: [],
      provenance,
    });
    await pool.query(
      `UPDATE ${schemaName}.mastra_knowledge_pages SET "updatedAt" = '2026-01-01' WHERE "scopeId" = $1`,
      [scope.id],
    );
    await pool.query(`UPDATE ${schemaName}.mastra_knowledge_notes SET "updatedAt" = '2026-01-01' WHERE id = $1`, [
      note.id,
    ]);
    const hits = await store.searchPages({ query: 'QUASAR', read: readOf('team:order') });
    expect(hits.map(hit => (hit.type === 'note' ? hit.note.id : hit.page.id))).toEqual([
      title.id,
      ...[first.id, second.id].sort(),
      note.id,
    ]);
  });

  it('searches lexically after filtering', async () => {
    const e = (await store.getScopesByAddress(['team:e']))[0]!;
    const page = await store.createPage({ parentId: e.id, name: 'Zebra crossing', provenance });
    await store.addNote({ pageId: page.id, text: 'zebra stripes', stampScopeIds: [e.id], mentions: [], provenance });
    const hits = await store.searchPages({ query: 'ZEBRA', read: readOf('team:e') });
    expect(hits.map(hit => hit.type)).toEqual(['page', 'note']);
    expect(await store.searchPages({ query: 'zebra', read: readOf('team:a') })).toEqual([]);
  });

  it('links an unlinked scope on a later run with a parent; a different parent is a conflict', async () => {
    const p1 = (await store.materializeScope({ address: 'org:p1', declaration: 'org:$o', name: 'P1', provenance }))
      .scope;
    const p2 = (await store.materializeScope({ address: 'org:p2', declaration: 'org:$o', name: 'P2', provenance }))
      .scope;
    const orphan = (
      await store.materializeScope({ address: 'team:late', declaration: 'team:$t', name: 'Late', provenance })
    ).scope;
    expect(orphan.parentId).toBeNull();
    const linked = await store.materializeScope({
      address: 'team:late',
      declaration: 'team:$t',
      name: 'Late',
      parentId: p1.id,
      provenance,
    });
    expect(linked.scope.parentId).toBe(p1.id);
    expect(linked.parentConflict).toBeUndefined();
    const again = await store.materializeScope({
      address: 'team:late',
      declaration: 'team:$t',
      name: 'Late',
      parentId: p2.id,
      provenance,
    });
    expect(again.scope.parentId).toBe(p1.id);
    expect(again.parentConflict).toEqual({ existingParentId: p1.id, requestedParentId: p2.id });
  });

  it('refuses moving or merging into a scope that already has the page key; deleted descendants do not count toward the cap', async () => {
    const x = (await store.materializeScope({ address: 'team:x', declaration: 'team:$t', name: 'X', provenance }))
      .scope;
    const y = (await store.materializeScope({ address: 'team:y', declaration: 'team:$t', name: 'Y', provenance }))
      .scope;
    const a = await store.createPage({ parentId: x.id, name: 'a', key: 'dup', provenance });
    const sameKeyElsewhere = await store.createPage({ parentId: y.id, name: 'b', key: 'dup', provenance });
    await expect(store.movePage({ id: a.id, expectedVersion: 1, parentId: y.id, provenance })).rejects.toMatchObject({
      key: 'dup',
      parentId: y.id,
    });
    await expect(store.movePage({ id: a.id, expectedVersion: 1, parentId: y.id, provenance })).rejects.toBeInstanceOf(
      KnowledgePageKeyConflictError,
    );
    expect(sameKeyElsewhere.key).toBe('dup');
    const src = await store.createPage({ parentId: x.id, name: 'src2', provenance });
    await store.createPage({ parentId: src.id, name: 'kid', key: 'dup2', provenance });
    const tgt = await store.createPage({ parentId: y.id, name: 'tgt2', provenance });
    await store.createPage({ parentId: tgt.id, name: 'kid2', key: 'dup2', provenance });
    await expect(
      store.mergePages({ sourceId: src.id, sourceVersion: 1, targetId: tgt.id, provenance }),
    ).rejects.toBeInstanceOf(KnowledgePageKeyConflictError);
    const holder = await store.createPage({ parentId: x.id, name: 'holder', provenance });
    await client.query(
      `INSERT INTO "${schemaName}"."mastra_knowledge_pages" ("id","scopeId","parentId","isScope","position","name","canonicalName","depth","version","createdBy","updatedBy","createdAt","updatedAt","deletedAt")
       SELECT 'gone-' || g, $1, $2, FALSE, 'm', 'gone' || g, 'gone' || g, 2, 1, '{"author":"x"}', '{"author":"x"}', now(), now(), now() FROM generate_series(1, ${MAX_KNOWLEDGE_MOVE_PAGES + 5}) g`,
      [x.id, holder.id],
    );
    await expect(
      store.movePage({ id: holder.id, expectedVersion: 1, parentId: y.id, provenance }),
    ).resolves.toMatchObject({ scopeId: y.id });
  });

  it('drops the per-scope key index an earlier alpha database kept, so sibling keys work', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS stale_key_test CASCADE`);
    await pool.query(`CREATE SCHEMA stale_key_test`);
    await initPgKnowledgePagesSchema(client, 'stale_key_test');
    await pool.query(
      `CREATE UNIQUE INDEX "mastra_knowledge_pages_key_uq" ON stale_key_test.mastra_knowledge_pages ("scopeId", key) WHERE key IS NOT NULL AND "deletedAt" IS NULL`,
    );
    await initPgKnowledgePagesSchema(client, 'stale_key_test');
    const indexes = (await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'stale_key_test'`)).rows.map(
      r => r.indexname,
    );
    expect(indexes).not.toContain('mastra_knowledge_pages_key_uq');
    expect(indexes).toContain('mastra_knowledge_pages_parent_key_uq');
    await pool.query(`DROP SCHEMA stale_key_test CASCADE`);
  });

  it('keeps pins from before pin kinds as page pins and then takes a list pin on the same page', async () => {
    const schema = 'pin_kind_upgrade_test';
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schema}`);
    await initPgKnowledgePagesSchema(client, schema);
    const old = new PgKnowledgePages({
      client,
      schemaName: schema,
      bounds: async () => ({
        assertKnowledgePageDescriptionWithinBound: () => {},
        assertKnowledgeNoteTextWithinBound: () => {},
      }),
    });
    const { scope } = await old.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    const page = await old.createPage({ parentId: scope.id, name: 'Policy', body: 'Be kind.', provenance });
    // The pins table as it shipped before kinds: one pin per page.
    await pool.query(`DROP TABLE ${schema}.mastra_knowledge_pins`);
    await pool.query(`CREATE TABLE ${schema}.mastra_knowledge_pins (
      "id" text PRIMARY KEY, "pageId" text NOT NULL UNIQUE REFERENCES ${schema}.mastra_knowledge_pages ("id"),
      "audience" text[] NOT NULL, "createdBy" text NOT NULL, "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL)`);
    await pool.query(
      `INSERT INTO ${schema}.mastra_knowledge_pins VALUES ('pin-old', $1, '{org:acme}', 'agent:alex', now(), now())`,
      [page.id],
    );

    await initPgKnowledgePagesSchema(client, schema);
    await initPgKnowledgePagesSchema(client, schema);
    const { pins } = await old.listPins({ audience: ['org:acme'], read: 'all' });
    expect(pins).toMatchObject([{ id: 'pin-old', pageId: page.id, kind: 'page', audience: ['org:acme'] }]);
    await old.addPinAudience({ pageId: page.id, kind: 'list', depth: 2, audience: ['org:acme'], createdBy: 'a' });
    const kinds = (await old.listPins({ audience: ['org:acme'], read: 'all' })).pins.map(pin => [pin.kind, pin.depth]);
    expect(kinds.sort()).toEqual([
      ['list', 2],
      ['page', undefined],
    ]);
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  });

  it('adds the item target column to link tables from before it, keeping their rows', async () => {
    const schema = 'link_item_target_upgrade_test';
    const init = async () => {
      await initPgKnowledgePagesSchema(client, schema);
      for (const statement of pgKnowledgeSequencesDDL(schema)) await pool.query(statement);
    };
    const tables = ['mastra_knowledge_page_links', 'mastra_knowledge_sequence_item_links'];
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${schema}`);
    await init();
    // The link tables as they shipped before item targets.
    for (const table of tables) await pool.query(`ALTER TABLE ${schema}.${table} DROP COLUMN "toItemId"`);
    await pool.query(`INSERT INTO ${schema}.mastra_knowledge_page_links VALUES ('from', 'runbook', 'to', 1)`);
    await pool.query(
      `INSERT INTO ${schema}.mastra_knowledge_sequence_item_links VALUES ('seq', 'item', 'runbook', 'to', 1)`,
    );

    await init();
    await init();
    for (const table of tables) {
      expect((await pool.query(`SELECT "toItemId" FROM ${schema}.${table}`)).rows).toEqual([{ toItemId: null }]);
    }
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  });

  it('refuses an unknown schema version until reset, and resets only Knowledge tables', async () => {
    await pool.query(`DROP SCHEMA IF EXISTS legacy_test CASCADE`);
    await pool.query(`CREATE SCHEMA legacy_test`);
    await initPgKnowledgePagesSchema(client, 'legacy_test');
    await pool.query(`UPDATE legacy_test.mastra_knowledge_access_state SET "schemaVersion" = 5`);
    await pool.query(`CREATE TABLE legacy_test.mastra_knowledge_nodes (id text)`);
    await pool.query(`CREATE TABLE legacy_test.mastra_messages_keep (id text)`);
    await expect(initPgKnowledgePagesSchema(client, 'legacy_test')).rejects.toBeInstanceOf(
      PgKnowledgeResetRequiredError,
    );
    await resetPgKnowledgePagesSchema(client, 'legacy_test');
    const tables = (
      await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='legacy_test'`)
    ).rows.map(r => r.table_name);
    expect(tables).toContain('mastra_messages_keep');
    expect(tables).not.toContain('mastra_knowledge_nodes');
    expect(tables).toContain('mastra_knowledge_pages');
    await pool.query(`DROP SCHEMA legacy_test CASCADE`);
  });

  it('lists pages across every scope a prefix read reaches, in name order, and nothing else', async () => {
    const decl = 'reach:$o/thread:$t';
    const mk = async (address: string) =>
      (await store.materializeScope({ address, declaration: decl, name: address, provenance })).scope;
    const a = await mk('reach:p1/thread:a');
    const b = await mk('reach:p1/thread:b');
    const other = await mk('reach:p2/thread:a');
    const decoy = await mk('reach:p1_thread:x');
    for (const [scope, names] of [
      [a, ['n1', 'n3', 'n5']],
      [b, ['n2', 'n4', 'n6']],
      [other, ['n0']],
      [decoy, ['nd']],
    ] as const) {
      for (const name of names) await store.createPage({ parentId: scope.id, name, provenance });
    }
    const read = (prefix: string): KnowledgeReadScope => ({
      addresses: [],
      prefixes: [{ declaration: decl, prefix }],
      children: [],
    });
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await store.listPages({ read: read('reach:p1/'), limit: 2, cursor });
      names.push(...result.pages.map(page => page.name));
      cursor = result.nextCursor;
    } while (cursor);
    expect(names).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6']);
    expect((await store.listPages({ read: read('reach:p_/') })).pages).toEqual([]);
    expect((await store.listPages({ read: read('REACH:P1/') })).pages).toEqual([]);
    expect((await store.listPages({ read: read('reach:p1/'), scopeId: other.id })).pages).toEqual([]);
  });
});
