import type { KnowledgePageWrite } from '@mastra/core/storage';
import { createKnowledgeUlid } from '@mastra/core/storage';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_batch_writes_test';
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await store.init();
  await store.importers!.init();
  const { scope } = await store.materializeScope({
    address: 'org:acme',
    declaration: 'org:$orgId',
    name: 'Acme',
    provenance,
  });
  scopeId = scope.id;
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
  Client.prototype.query = query;
});

/** Statements sent to the database, BEGIN and COMMIT excluded. */
let sent: string[] | null = null;
const query = Client.prototype.query;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  sent?.push(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
  return (query as (...a: unknown[]) => unknown).apply(this, args);
} as never;

async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  sent = [];
  try {
    await write();
    return sent.filter(text => !/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(text)).length;
  } finally {
    sent = null;
  }
}

/** `n` pages, each a child of the one before, each then updated, noted and linked. */
function batch(n: number, label: string): KnowledgePageWrite[] {
  const ids = Array.from({ length: n }, () => createKnowledgeUlid());
  const writes: KnowledgePageWrite[] = [];
  ids.forEach((id, i) =>
    writes.push({
      op: 'create',
      id,
      scopeId,
      parentId: i === 0 ? scopeId : ids[i - 1]!,
      key: `${label}${i}`,
      name: `${label} ${i}`,
      position: 'a0',
      depth: i + 1,
      provenance,
    }),
  );
  for (const id of ids) {
    writes.push({ op: 'update', id, scopeId, expectedVersion: 1, body: `body of ${id}`, provenance });
    writes.push({
      op: 'add-note',
      id: createKnowledgeUlid(),
      pageId: id,
      scopeId,
      text: 'a note',
      stampScopeIds: [scopeId],
      mentions: [ids[0]!],
      provenance,
    });
    writes.push({ op: 'replace-links', pageId: id, links: [{ ref: 'elsewhere', toPageId: null, count: 1 }] });
  }
  return writes;
}

describe('KnowledgePG batch writes', () => {
  it('reports page re-key and re-keys a page in a batch move at no extra statement', async () => {
    expect(store.getCapabilities().supportsPageRekey).toBe(true);
    const make = async (key: string) => {
      const id = createKnowledgeUlid();
      await store.applyPageWrites({
        writes: [
          { op: 'create', id, scopeId, parentId: scopeId, key, name: key, position: 'a0', depth: 1, provenance },
        ],
      });
      return id;
    };
    const move = (id: string, key?: string): KnowledgePageWrite => ({
      op: 'move',
      id,
      fromScopeId: scopeId,
      expectedVersion: 1,
      parentId: scopeId,
      scopeId,
      depth: 1,
      position: 'a1',
      ...(key === undefined ? {} : { key }),
      provenance,
    });
    const plain = await make(`plain-${createKnowledgeUlid()}`);
    const renamed = await make(`old-${createKnowledgeUlid()}`);
    const plainCount = await statementsFor(() => store.applyPageWrites({ writes: [move(plain)] }));
    const newKey = `new-${createKnowledgeUlid()}`;
    expect(await statementsFor(() => store.applyPageWrites({ writes: [move(renamed, newKey)] }))).toBe(plainCount);
    expect(await store.getPage({ id: renamed, read: 'all' })).toMatchObject({ key: newKey, version: 2 });
  });

  it('applies 5 or 20 pages of creates, updates, notes and links in the same few statements', async () => {
    // The first save looks for the page fills table; later ones know it is there.
    await store.importers!.listPageFills!({ owner: 'core', bindingId: 'none' });
    const five = await statementsFor(() => store.applyPageWrites({ writes: batch(5, 'five') }));
    const twenty = await statementsFor(() => store.applyPageWrites({ writes: batch(20, 'twenty') }));
    // Insert, update, waiting pages whose text was saved, note pages and stamps locked, notes, stamps, mentions, link delete, link insert, activity.
    expect(five).toBe(10);
    expect(twenty).toBe(five);
    const deepest = await store.getPageByPath({
      scopeId,
      path: Array.from({ length: 20 }, (_, i) => `twenty${i}`),
      read: 'all',
    });
    expect(deepest).toMatchObject({ version: 2, name: 'twenty 19' });
  });

  it('adds one statement in total for pages both moved and updated', async () => {
    const writes = batch(5, 'mixed');
    const ids = writes.flatMap(w => (w.op === 'create' ? [w.id] : []));
    const move = (id: string, expectedVersion: number, i: number): KnowledgePageWrite => ({
      op: 'move',
      id,
      fromScopeId: scopeId,
      expectedVersion,
      parentId: scopeId,
      scopeId,
      depth: 1,
      position: `b${i}`,
      provenance: { author: 'mover' },
    });
    const edit = (id: string, expectedVersion: number): KnowledgePageWrite => ({
      op: 'update',
      id,
      scopeId,
      expectedVersion,
      body: 'edited',
      provenance: { author: 'editor' },
    });
    // Two pages moved then edited, two edited then moved: each store reorders one pair.
    const [a, b, c, d] = ids.slice(1) as [string, string, string, string];
    const mixed = [
      ...writes,
      move(a, 2, 0),
      edit(a, 3),
      move(b, 2, 1),
      edit(b, 3),
      edit(c, 2),
      move(c, 3, 2),
      edit(d, 2),
      move(d, 3, 3),
    ];
    // 10 as above, one statement per move, a second update round, and one updatedBy fix-up for the
    // pages moved then edited (PG runs updates before moves).
    expect(await statementsFor(() => store.applyPageWrites({ writes: mixed }))).toBe(10 + 4 + 1 + 1);
    expect(await store.getPage({ id: a, read: 'all' })).toMatchObject({ version: 4, updatedBy: { author: 'editor' } });
    expect(await store.getPage({ id: d, read: 'all' })).toMatchObject({ version: 4, updatedBy: { author: 'mover' } });
  });

  it("saves 20 pages' imported nodes in three statements", async () => {
    await store.importers!.registerBinding({ id: 'b1', importer: 'notion', target: 'org:acme#notion' });
    // Nodes name their pages by id only, so this test needs none of the pages the others create.
    const saves = Array.from({ length: 20 }, (_, i) => ({
      bindingId: 'b1',
      sourceId: `s${i}`,
      pageId: createKnowledgeUlid(),
      kind: 'page' as const,
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links: [{ sourceId: 's0', rel: null }],
      linkSection: null,
      template: null,
      stub: false,
      adopted: false,
      unsettled: false,
    }));
    // Node and link-row delete in one statement, node upsert, link-row delete, link-row insert.
    expect(await statementsFor(() => store.importers!.writeNodes!({ deletes: [], saves }))).toBe(4);
    expect(await store.importers!.getNodes!('b1', ['s19'])).toMatchObject([{ pageId: saves[19]!.pageId }]);
  });

  it('lets two concurrent batches save one node, as two concurrent saveNode calls do', async () => {
    await store.importers!.registerBinding({ id: 'race', importer: 'notion', target: 'org:acme#race' });
    const node = (pageId: string, links: { sourceId: string; rel: null }[] = []) => ({
      bindingId: 'race',
      sourceId: 'n',
      pageId,
      kind: 'page' as const,
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links,
      linkSection: null,
      template: null,
      stub: false,
      adopted: false,
      unsettled: false,
    });
    await store.importers!.saveNode(node(createKnowledgeUlid()));
    // Hold the row so both batches queue behind it, then let them go one after the other.
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM ${schemaName}.mastra_knowledge_importer_nodes WHERE binding_id = 'race' AND source_id = 'n' FOR UPDATE`,
      );
      // Each batch points n somewhere else; whichever lands last, n's link rows are its links only.
      const writes = ['x', 'y'].map(target =>
        store.importers!.writeNodes!({
          deletes: [],
          saves: [node(createKnowledgeUlid(), [{ sourceId: target, rel: null }])],
        }),
      );
      for (let waiting = 0, polls = 0; waiting < 2; polls++) {
        if (polls > 250) throw new Error('both batches never queued on the held row');
        await new Promise(resolve => setTimeout(resolve, 20));
        const { rows } = await pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%importer_nodes%'`,
        );
        waiting = rows[0].n;
      }
      await holder.query('COMMIT');
      const results = await Promise.allSettled(writes);
      expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);
      const final = await store.importers!.getNode('race', 'n');
      const [target] = final!.links.map(link => link.sourceId);
      expect(['x', 'y']).toContain(target);
      const other = target === 'x' ? 'y' : 'x';
      expect((await store.importers!.listLinkingNodes('race', [target!])).items).toEqual(['n']);
      expect((await store.importers!.listLinkingNodes('race', [other])).items).toEqual([]);
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      holder.release();
    }
  });
});
