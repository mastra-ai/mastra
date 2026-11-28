import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from '.';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = 'knowledge_batch_reads_test';
const pool = new Pool({ connectionString });
const store = new KnowledgePG({ pool, schemaName });
const provenance = { author: 'alex' };

let scopeId = '';
const leaves: string[] = [];
const paths: string[][] = [];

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
  const importers = store.importers!;
  await importers.registerBinding({ id: 'b1', importer: 'notion', target: 'org:acme#notion' });
  for (const [i, pageId] of leaves.entries()) {
    await importers.saveNode({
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
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await pool.end();
});

// `pool.query` checks a connection out through `pool.connect` itself, so count queries only.
async function queriesFor(read: () => Promise<unknown>): Promise<number> {
  const query = vi.spyOn(pool, 'query');
  try {
    await read();
    return query.mock.calls.length;
  } finally {
    query.mockRestore();
  }
}

describe('KnowledgePG batch reads', () => {
  it('reads every chain in one statement', async () => {
    let chains: Record<string, unknown[]> = {};
    expect(await queriesFor(async () => (chains = await store.getPageChains({ ids: leaves, read: 'all' })))).toBe(1);
    expect(chains[leaves[5]!]).toHaveLength(7);
    expect(Object.keys(chains)).toHaveLength(leaves.length);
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

  it("reads every page's notes in one statement", async () => {
    let notes: Record<string, unknown[]> = {};
    expect(await queriesFor(async () => (notes = await store.listNotesByPages({ pageIds: leaves, read: 'all' })))).toBe(
      1,
    );
    expect(Object.values(notes).every(each => each.length === 1)).toBe(true);
  });

  it("reads every page's node in one statement", async () => {
    let nodes: unknown[] = [];
    expect(await queriesFor(async () => (nodes = await store.importers!.getNodesByPages(leaves)))).toBe(1);
    expect(nodes).toHaveLength(leaves.length);
  });
});
