import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import type { KnowledgePageWrite } from '@mastra/core/storage';
import { createKnowledgeUlid } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { KnowledgeLibSQL } from './index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-batch-writes-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const store = new KnowledgeLibSQL({ client });
const provenance = { author: 'alex' };

let scopeId = '';

beforeAll(async () => {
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
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Statements run on the write transaction. */
async function statementsFor(write: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const open = client.transaction.bind(client);
  const transaction = vi.spyOn(client, 'transaction').mockImplementation(async mode => {
    const tx = await open(mode);
    const execute = tx.execute.bind(tx);
    tx.execute = (statement => {
      count++;
      return execute(statement);
    }) as typeof tx.execute;
    return tx;
  });
  try {
    await write();
    return count;
  } finally {
    transaction.mockRestore();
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

describe('KnowledgeLibSQL batch writes', () => {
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
    // Parent paths, insert, update, waiting pages whose text was saved, notes, stamps, mentions, link delete, link insert, the check that
    // no page is under a sequence, activity.
    expect(five).toBe(11);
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
    // 11 as above, three statements per move (paths, row, subtree), a second update round, and one
    // updatedBy fix-up for the pages edited then moved (LibSQL runs moves before updates).
    expect(await statementsFor(() => store.applyPageWrites({ writes: mixed }))).toBe(11 + 4 * 3 + 1 + 1);
    expect(await store.getPage({ id: a, read: 'all' })).toMatchObject({ version: 4, updatedBy: { author: 'editor' } });
    expect(await store.getPage({ id: d, read: 'all' })).toMatchObject({ version: 4, updatedBy: { author: 'mover' } });
  });

  it("saves 20 pages' imported nodes in four statements", async () => {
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
    // Link-row delete, node delete, node insert, link-row insert.
    expect(await statementsFor(() => store.importers!.writeNodes!({ deletes: [], saves }))).toBe(4);
    expect(await store.importers!.getNodes!('b1', ['s19'])).toMatchObject([{ pageId: saves[19]!.pageId }]);
  });
});
