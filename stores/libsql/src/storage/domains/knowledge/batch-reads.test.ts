import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { KnowledgeLibSQL } from '.';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-batch-reads-'));
const client = createClient({ url: `file:${join(dir, 'knowledge.db')}` });
const store = new KnowledgeLibSQL({ client });
const provenance = { author: 'alex' };

let scopeId = '';
const leaves: string[] = [];
const paths: string[][] = [];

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
  // Three 6-deep chains: the reads below cover 18 pages each, so a per-row read would need dozens of queries.
  for (const branch of ['x', 'y', 'z']) {
    let parentId = scope.id;
    const path: string[] = [];
    for (let level = 0; level < 6; level++) {
      const key = `${branch}${level}`;
      path.push(key);
      const page = await store.createPage({ parentId, name: key, key, provenance });
      await store.addNote({
        pageId: page.id,
        text: `note ${key}`,
        stampScopeIds: [scope.id],
        mentions: [],
        provenance,
      });
      parentId = page.id;
      leaves.push(page.id);
      paths.push([...path]);
    }
  }
  await store.importers!.registerBinding({ id: 'b1', importer: 'notion', target: 'org:acme#notion' });
  for (const [i, pageId] of leaves.entries()) {
    await store.importers!.saveNode({
      bindingId: 'b1',
      sourceId: `s${i}`,
      pageId,
      kind: 'page',
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links: [],
      linkSection: null,
      stub: false,
      adopted: false,
      unsettled: false,
    });
  }
});
afterAll(() => {
  client.close();
  rmSync(dir, { recursive: true, force: true });
});

async function queriesFor(read: () => Promise<unknown>): Promise<number> {
  const execute = vi.spyOn(client, 'execute');
  try {
    await read();
    return execute.mock.calls.length;
  } finally {
    execute.mockRestore();
  }
}

describe('KnowledgeLibSQL batch reads', () => {
  it('reads every chain in one statement', async () => {
    let chains: Record<string, unknown[]> = {};
    expect(await queriesFor(async () => (chains = await store.getPageChains({ ids: leaves, read: 'all' })))).toBe(1);
    expect(chains[leaves[5]!]).toHaveLength(7);
  });

  it('reads every path in one statement', async () => {
    let found: unknown[] = [];
    expect(await queriesFor(async () => (found = await store.getPagesByPaths({ scopeId, paths, read: 'all' })))).toBe(
      1,
    );
    expect(found.map(page => (page as { id: string } | null)?.id)).toEqual(leaves);
  });

  it('reads every last child position in one statement', async () => {
    let positions: Record<string, string | null> = {};
    expect(await queriesFor(async () => (positions = await store.getLastChildPositions({ parentIds: leaves })))).toBe(
      1,
    );
    expect(Object.values(positions).filter(Boolean)).toHaveLength(leaves.length - 3);
  });

  it("reads every page's notes in three statements: notes, stamps, mentions", async () => {
    let notes: Record<string, unknown[]> = {};
    expect(await queriesFor(async () => (notes = await store.listNotesByPages({ pageIds: leaves, read: 'all' })))).toBe(
      3,
    );
    expect(Object.values(notes).every(each => each.length === 1)).toBe(true);
  });

  it("reads every page's node in one statement", async () => {
    let nodes: unknown[] = [];
    expect(await queriesFor(async () => (nodes = await store.importers!.getNodesByPages(leaves)))).toBe(1);
    expect(nodes).toHaveLength(leaves.length);
  });
});
