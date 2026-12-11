import { Knowledge, KnowledgeImporter } from '@mastra/core/knowledge';
import type { KnowledgeImporterContext, KnowledgeImporterOp } from '@mastra/core/knowledge';
import type { KnowledgePageWrite } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from '.';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_page_time_test';
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
});

const at = (iso: string) => new Date(iso);

async function channel(address: string) {
  const { scope } = await store.materializeScope({ address, declaration: 'org:$orgId', name: address, provenance });
  const page = await store.createPage({ parentId: scope.id, name: 'channel', key: 'channel', provenance });
  await store.sequences!.markSequence({ pageId: page.id });
  const read = async (window: { since?: Date; until?: Date } = {}) => {
    const { items } = await store.sequences!.listItems({
      sequenceId: page.id,
      read: 'all',
      order: 'asc',
      limit: 50,
      ...window,
    });
    return Promise.all(
      items.map(async item => ({
        name: (await store.getPage({ id: item.pageId!, read: 'all' }))!.name,
        at: item.occurredAt!.toISOString(),
      })),
    );
  };
  return { scope, page, read };
}

describe('KnowledgePG page time on a parent timeline', () => {
  it('sorts a created page at its time, falls back to createdAt, and follows updates', async () => {
    const { page, read } = await channel('org:single');
    const late = await store.createPage({
      parentId: page.id,
      name: 'late',
      occurredAt: at('2024-03-01T00:00:00.000Z'),
      provenance,
    });
    const early = await store.createPage({
      parentId: page.id,
      name: 'early',
      occurredAt: at('2024-01-01T00:00:00.000Z'),
      provenance,
    });
    const plain = await store.createPage({ parentId: page.id, name: 'plain', provenance });
    expect(early.occurredAt?.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(plain.occurredAt).toBeUndefined();
    expect(await read()).toEqual([
      { name: 'early', at: '2024-01-01T00:00:00.000Z' },
      { name: 'late', at: '2024-03-01T00:00:00.000Z' },
      { name: 'plain', at: plain.createdAt.toISOString() },
    ]);
    expect(await read({ since: at('2024-02-01T00:00:00.000Z'), until: at('2024-04-01T00:00:00.000Z') })).toEqual([
      { name: 'late', at: '2024-03-01T00:00:00.000Z' },
    ]);

    // A rename keeps the time; a new time moves the item; null falls back to createdAt.
    const renamed = await store.updatePage({ id: late.id, expectedVersion: late.version, name: 'later', provenance });
    expect(renamed.occurredAt?.toISOString()).toBe('2024-03-01T00:00:00.000Z');
    const moved = await store.updatePage({
      id: early.id,
      expectedVersion: early.version,
      occurredAt: at('2024-05-01T00:00:00.000Z'),
      provenance,
    });
    expect(await read()).toEqual([
      { name: 'later', at: '2024-03-01T00:00:00.000Z' },
      { name: 'early', at: '2024-05-01T00:00:00.000Z' },
      { name: 'plain', at: plain.createdAt.toISOString() },
    ]);
    const cleared = await store.updatePage({
      id: early.id,
      expectedVersion: moved.version,
      occurredAt: null,
      provenance,
    });
    expect(cleared.occurredAt).toBeUndefined();
    expect((await read()).find(item => item.name === 'early')).toEqual({
      name: 'early',
      at: early.createdAt.toISOString(),
    });
  });

  it('places pages a batch creates, updates, moves in and out of, and deletes under a timeline', async () => {
    const { scope, page, read } = await channel('org:batch');
    const elsewhere = await store.createPage({ parentId: scope.id, name: 'elsewhere', key: 'elsewhere', provenance });
    const create = (id: string, parentId: string, depth: number, occurredAt?: Date): KnowledgePageWrite => ({
      op: 'create',
      id,
      scopeId: scope.id,
      parentId,
      key: id.toLowerCase(),
      name: id,
      position: `a${id.length}`,
      depth,
      ...(occurredAt ? { occurredAt } : {}),
      provenance,
    });
    await store.applyPageWrites({
      writes: [
        create('T1', page.id, 2, at('2024-02-01T00:00:00.000Z')),
        create('T2', page.id, 2, at('2024-01-01T00:00:00.000Z')),
        create('OUTSIDE', elsewhere.id, 2, at('2024-01-15T00:00:00.000Z')),
      ],
    });
    expect(await read()).toEqual([
      { name: 'T2', at: '2024-01-01T00:00:00.000Z' },
      { name: 'T1', at: '2024-02-01T00:00:00.000Z' },
    ]);

    // Update a time; move a page in from outside, and one out; delete one.
    const [t1, outside] = await Promise.all(['T1', 'OUTSIDE'].map(id => store.getPage({ id, read: 'all' })));
    await store.applyPageWrites({
      writes: [
        {
          op: 'update',
          id: 'T1',
          scopeId: scope.id,
          expectedVersion: t1!.version,
          occurredAt: at('2023-12-01T00:00:00.000Z'),
          provenance,
        },
        {
          op: 'move',
          id: 'OUTSIDE',
          fromScopeId: scope.id,
          expectedVersion: outside!.version,
          parentId: page.id,
          scopeId: scope.id,
          depth: 2,
          position: 'b0',
          provenance,
        },
      ],
    });
    expect(await read()).toEqual([
      { name: 'T1', at: '2023-12-01T00:00:00.000Z' },
      { name: 'T2', at: '2024-01-01T00:00:00.000Z' },
      { name: 'OUTSIDE', at: '2024-01-15T00:00:00.000Z' },
    ]);
    const [t2, inside] = await Promise.all(['T2', 'OUTSIDE'].map(id => store.getPage({ id, read: 'all' })));
    await store.applyPageWrites({
      writes: [
        {
          op: 'move',
          id: 'OUTSIDE',
          fromScopeId: scope.id,
          expectedVersion: inside!.version,
          parentId: elsewhere.id,
          scopeId: scope.id,
          depth: 2,
          position: 'b1',
          provenance,
        },
        { op: 'delete', id: 'T2', scopeId: scope.id, expectedVersion: t2!.version, deletedBy: 'alex' },
      ],
    });
    expect(await read()).toEqual([{ name: 'T1', at: '2023-12-01T00:00:00.000Z' }]);
  });
});

class Chat extends KnowledgeImporter({ id: 'chat', label: 'Chat' }) {
  static ops: KnowledgeImporterOp[] = [];
  async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
    for (const op of Chat.ops) if (op.op === 'upsert') await ctx.items.upsert(op.item);
  }
}

describe('KnowledgePG importer thread pages on the channel timeline', () => {
  it('backfills threads beside their messages, and a rerun changes nothing', async () => {
    const importSchema = 'knowledge_page_time_import_test';
    await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    await pool.query(`CREATE SCHEMA ${importSchema}`);
    try {
      const knowledge = new Knowledge({
        scopes: { 'docs:$orgId': {} },
        storage: new PostgresStore({ id: 'page-time', pool, schemaName: importSchema }),
        importers: [new Chat({ id: 'b1', target: 'docs:acme#chat' })],
      });
      Chat.ops = [
        { op: 'upsert', item: { sourceId: 'channel', title: 'Channel', body: '', sequence: { orderBy: 'timeline' } } },
        ...['2024-03-01', '2024-01-01', '2024-02-01'].map(
          (day, i): KnowledgeImporterOp => ({
            op: 'upsert',
            item: {
              sourceId: `t${i}`,
              title: `t${i}`,
              body: 'thread',
              parent: 'channel',
              occurredAt: `${day}T00:00:00.000Z`,
            },
          }),
        ),
      ];
      expect(await knowledge.importers!.run('b1')).toMatchObject({ outcome: 'succeeded' });
      const storage = await knowledge.getStorage();
      const [scope] = await storage.getScopesByAddress(['docs:acme']);
      const sequence = (await storage.getPageByPath({ scopeId: scope!.id, path: ['chat', 'channel'], read: 'all' }))!;
      const read = async () => {
        const { items } = await storage.sequences!.listItems({
          sequenceId: sequence.id,
          read: 'all',
          order: 'asc',
          limit: 50,
        });
        return items.map(item => [item.title, item.occurredAt!.toISOString(), item.version]);
      };
      const first = await read();
      expect(first).toEqual([
        ['t1', '2024-01-01T00:00:00.000Z', 1],
        ['t2', '2024-02-01T00:00:00.000Z', 1],
        ['t0', '2024-03-01T00:00:00.000Z', 1],
      ]);
      expect(await knowledge.importers!.run('b1')).toMatchObject({
        outcome: 'succeeded',
        counts: { created: 0, updated: 0 },
      });
      expect(await read()).toEqual(first);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${importSchema} CASCADE`);
    }
  });
});

describe('KnowledgePG pages from before page times', () => {
  it('gains the time column on init; older pages keep sorting at createdAt', async () => {
    const { page, read } = await channel('org:upgrade');
    const old = await store.createPage({ parentId: page.id, name: 'old', provenance });
    await pool.query(`ALTER TABLE ${schemaName}.mastra_knowledge_pages DROP COLUMN "occurredAt"`);
    const upgraded = new KnowledgePG({ pool, schemaName });
    await upgraded.init();
    await upgraded.init();
    expect((await upgraded.getPage({ id: old.id, read: 'all' }))!.occurredAt).toBeUndefined();
    await upgraded.createPage({
      parentId: page.id,
      name: 'new',
      occurredAt: at('2020-01-01T00:00:00.000Z'),
      provenance,
    });
    expect(await read()).toEqual([
      { name: 'new', at: '2020-01-01T00:00:00.000Z' },
      { name: 'old', at: old.createdAt.toISOString() },
    ]);
  });
});
