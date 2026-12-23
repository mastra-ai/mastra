import { coreFeatures } from '@mastra/core/features';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

import { KnowledgePG } from './index';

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
      template: null,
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

  it('reads a single deep path in one statement', async () => {
    const queries = await queriesFor(async () => {
      const page = await store.getPageByPath({ scopeId, path: paths[5]!, read: 'all' });
      expect(page?.id).toBe(leaves[5]);
    });
    expect(queries).toBe(1);
  });

  it('reads every path in one statement', async () => {
    let found: unknown[] = [];
    expect(await queriesFor(async () => (found = await store.getPagesByPaths({ scopeId, paths, read: 'all' })))).toBe(
      1,
    );
    expect(found.map(page => (page as { id: string } | null)?.id)).toEqual(leaves);
  });

  it('reads every path under several scopes in one statement', async () => {
    const { scope: other } = await store.materializeScope({
      address: 'org:globex',
      declaration: 'org:$orgId',
      name: 'Globex',
      provenance,
    });
    const g = await store.createPage({ parentId: other.id, name: 'g', key: 'g', provenance });
    const lookups = [...paths.map(path => ({ scopeId, path })), { scopeId: other.id, path: ['g'] }];
    let found: unknown[] = [];
    expect(await queriesFor(async () => (found = await store.getPagesAtPaths({ lookups, read: 'all' })))).toBe(1);
    expect(found.map(page => (page as { id: string } | null)?.id)).toEqual([...leaves, g.id]);
  });

  it('lists pins across every tier, with their total, in one statement', async () => {
    for (const [i, pageId] of leaves.slice(0, 4).entries()) {
      await store.addPinAudience({ pageId, audience: [i % 2 ? 'agent:sam' : 'team:low'], createdBy: 'agent:alex' });
    }
    let listed: { pins: { pageId: string }[]; total?: number } = { pins: [] };
    const tiers = [['agent:sam'], ['team:low']];
    expect(
      await queriesFor(
        async () => (listed = await store.listPinsByTier({ tiers, read: 'all', limit: 3, count: true })),
      ),
    ).toBe(1);
    expect(listed.total).toBe(4);
    expect(listed.pins.map(pin => pin.pageId)).toEqual([leaves[3], leaves[1], leaves[2]]);
  });

  it('reads every last child position in one statement', async () => {
    let positions: Record<string, string | null> = {};
    expect(await queriesFor(async () => (positions = await store.getLastChildPositions({ parentIds: leaves })))).toBe(
      1,
    );
    expect(Object.values(positions).filter(Boolean)).toHaveLength(leaves.length - 3);
  });

  it("reads every page's subtree in one statement", async () => {
    let subtrees: Record<string, { id: string }[] | null> = {};
    expect(await queriesFor(async () => (subtrees = await store.getPageSubtrees({ rootIds: leaves, limit: 10 })))).toBe(
      1,
    );
    // Each chain's top page carries the five below it; each leaf carries none.
    expect(subtrees[leaves[0]!]!.map(page => page.id).sort()).toEqual(leaves.slice(1, 6).sort());
    expect(subtrees[leaves[5]!]).toEqual([]);
    expect(Object.keys(subtrees)).toHaveLength(leaves.length);
  });

  it('reads a subtree the shared row limit may have cut short again on its own', async () => {
    let subtrees: Record<string, { id: string }[] | null> = {};
    // x0 has five pages under it, past the limit; x3 has two, at it, and may be cut by x0's rows.
    const statements = await queriesFor(
      async () => (subtrees = await store.getPageSubtrees({ rootIds: [leaves[0]!, leaves[3]!], limit: 2 })),
    );
    expect(statements).toBeLessThanOrEqual(2);
    expect(subtrees[leaves[0]!]).toBeNull();
    expect(subtrees[leaves[3]!]!.map(page => page.id).sort()).toEqual(leaves.slice(4, 6).sort());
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

it('reports verified limits and resolves 100-level paths', async () => {
  expect(store).toMatchObject({ knowledgeLimits: { pageDepth: 100, linkRefLength: 8192 } });
  let parentId = scopeId;
  const path: string[] = [];
  for (let i = 0; i < 100; i++) {
    const key = `depth-${i}`;
    path.push(key);
    parentId = (await store.createPage({ parentId, key, name: key, provenance })).id;
  }
  expect((await store.getPageByPath({ scopeId, path, read: 'all' }))?.id).toBe(parentId);
  await expect(store.createPage({ parentId, key: 'extra', name: 'extra', provenance })).rejects.toThrow(
    'more than 100 levels',
  );
});

it('bounds the link migration lock wait and releases its session for retry', async () => {
  const blocker = await pool.connect();
  const config = { pool, schemaName };
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `mastra-knowledge-sequences-schema:${schemaName}`,
    ]);
    const start = performance.now();
    await expect(
      KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: false, lockTimeoutMs: 100 }),
    ).rejects.toMatchObject({ code: '55P03' });
    expect(performance.now() - start).toBeLessThan(3000);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  await KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: false, lockTimeoutMs: 1000 });
});

it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])(
  'rejects invalid migration lock timeout %s',
  async lockTimeoutMs => {
    await expect(
      KnowledgePG.migrateKnowledgeLinkIndexes({ pool, schemaName }, { activate: false, lockTimeoutMs }),
    ).rejects.toThrow(RangeError);
  },
);

it('keeps legacy limits until activation and refuses incomplete active indexes', async () => {
  const schemaName = 'knowledge_batch_link_upgrade_test';
  const config = { pool, schemaName, autoMigrateKnowledgeLinkIndexes: false };
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE; CREATE SCHEMA ${schemaName}`);
  try {
    await new KnowledgePG(config).init();
    await pool.query(`ALTER TABLE ${schemaName}.mastra_knowledge_access_state DROP COLUMN "linkLimits";
      DROP INDEX ${schemaName}.mastra_knowledge_page_source_digest, ${schemaName}.mastra_knowledge_page_unresolved_digest,
        ${schemaName}.mastra_knowledge_page_target_digest, ${schemaName}.mastra_knowledge_item_source_digest,
        ${schemaName}.mastra_knowledge_item_ref_prefix;
      ALTER TABLE ${schemaName}.mastra_knowledge_page_links ADD PRIMARY KEY ("fromPageId", ref);
      ALTER TABLE ${schemaName}.mastra_knowledge_sequence_item_links ADD PRIMARY KEY ("sequenceId", "itemId", ref);
      INSERT INTO ${schemaName}.mastra_knowledge_page_links ("fromPageId",ref,count) VALUES ('a','org:acme#b',1)`);
    const legacy = new KnowledgePG(config);
    await legacy.init();
    expect(legacy.knowledgeLimits).toBeUndefined();
    const catalog = async () =>
      (await pool.query(`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 ORDER BY indexname`, [schemaName])).rows;
    await pool.query(`CREATE INDEX custom_ref ON ${schemaName}.mastra_knowledge_page_links(ref)`);
    const before = await catalog();
    await expect(KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: false })).rejects.toThrow(
      'Unexpected Knowledge ref index',
    );
    expect(await catalog()).toEqual(before);
    await pool.query(`DROP INDEX ${schemaName}.custom_ref`);
    await KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: false });
    const staged = new KnowledgePG(config);
    await staged.verifyKnowledgeLimits();
    expect(staged.knowledgeLimits).toBeUndefined();
    await KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: true });
    const active = new KnowledgePG(config);
    await active.verifyKnowledgeLimits();
    expect(active.knowledgeLimits?.pageDepth).toBe(100);
    expect(await active.listPageBodyLinkSources({ refs: ['org:acme#b'] })).toEqual(['a']);
    await pool.query(`DROP INDEX ${schemaName}.mastra_knowledge_item_ref_prefix`);
    await expect(new KnowledgePG(config).verifyKnowledgeLimits()).rejects.toThrow('Missing or invalid');
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  }
});

it('keeps fresh installs on legacy limits with older Core, including verification without init', async () => {
  const schemaName = 'knowledge_batch_old_core_test';
  const config = { pool, schemaName, autoMigrateKnowledgeLinkIndexes: false };
  const has = coreFeatures.has.bind(coreFeatures);
  const spy = vi.spyOn(coreFeatures, 'has').mockImplementation(flag => flag !== 'knowledge-page-limits' && has(flag));
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE; CREATE SCHEMA ${schemaName}`);
    const old = new KnowledgePG(config);
    await old.init();
    expect(old.knowledgeLimits).toBeUndefined();
    const disabled = new KnowledgePG(config);
    await disabled.verifyKnowledgeLimits();
    expect(disabled.knowledgeLimits).toBeUndefined();
    await expect(
      new KnowledgePG({ pool, schemaName: 'knowledge_batch_reads_test' }).verifyKnowledgeLimits(),
    ).rejects.toThrow('Upgrade Core');
    spy.mockRestore();
    const upgraded = new KnowledgePG(config);
    await upgraded.init();
    expect(upgraded.knowledgeLimits).toBeUndefined();
    await KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: true });
    const current = new KnowledgePG(config);
    await current.verifyKnowledgeLimits();
    expect(current.knowledgeLimits?.pageDepth).toBe(100);
  } finally {
    spy.mockRestore();
    await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  }
});

it('allows manual Knowledge init with disableInit but verifies activated schemas on access', async () => {
  const schemaName = `manual_init_${process.pid}`;
  const open = () => new PostgresStore({ id: 'manual', pool, schemaName, disableInit: true }).getStore('knowledge');
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  try {
    const domain = await open();
    expect(domain!.knowledgeLimits).toBeUndefined();
    await domain!.init();
    expect(domain!.knowledgeLimits?.pageDepth).toBe(100);
    expect((await open())!.knowledgeLimits?.pageDepth).toBe(100);
    await pool.query(`DROP INDEX "${schemaName}".mastra_knowledge_item_ref_prefix`);
    await expect(open()).rejects.toThrow('Missing or invalid');
  } finally {
    await pool.query(`DROP SCHEMA "${schemaName}" CASCADE`);
  }
});
