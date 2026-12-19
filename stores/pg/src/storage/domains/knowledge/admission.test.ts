import { coreFeatures } from '@mastra/core/features';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemaName = `knowledge_admission_${process.pid}`;
const config = { pool, schemaName };
const state = `${schemaName}.mastra_knowledge_access_state`;
const incompatible = { name: 'KnowledgeCompatibilityError', code: 'KNOWLEDGE_INCOMPATIBLE' };
function oldCore() {
  const has = coreFeatures.has.bind(coreFeatures);
  vi.spyOn(coreFeatures, 'has').mockImplementation(flag => flag !== 'knowledge-page-limits' && has(flag));
}
beforeEach(async () => {
  await pool.query(`CREATE SCHEMA ${schemaName}`);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await pool.query(`DROP SCHEMA ${schemaName} CASCADE`);
});
afterAll(async () => {
  await pool.end();
});

describe('Knowledge compatibility admission', () => {
  it('retries first-time setup on older Core after sequence creation fails', async () => {
    oldCore();
    // A table needs its own row type. Block the sequence table but allow all page DDL.
    const type = `${schemaName}.mastra_knowledge_sequences`;
    await pool.query(`CREATE TYPE ${type} AS ENUM ('blocked')`);
    await expect(new KnowledgePG(config).init()).rejects.toThrow(/mastra_knowledge_sequences/);
    await pool.query(`DROP TYPE ${type}`);
    expect.soft((await pool.query('SELECT to_regclass($1) AS marker', [state])).rows).toEqual([{ marker: null }]);
    const retry = new KnowledgePG(config);
    await retry.init();
    expect((await pool.query(`SELECT "linkLimits" FROM ${state}`)).rows).toEqual([{ linkLimits: 'legacy' }]);
    expect(await retry.sequences!.getSequence({ pageId: 'missing' })).toBeNull();
  });
  it('provisions only legacy keys for older Core, then upgrades without admitting verified readers', async () => {
    oldCore();
    const legacy = new KnowledgePG(config);
    await legacy.init();
    expect((await pool.query(`SELECT "linkLimits" FROM ${state}`)).rows).toEqual([{ linkLimits: 'legacy' }]);
    const indexes = (
      await pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND tablename IN ($2,$3)', [
        schemaName,
        'mastra_knowledge_page_links',
        'mastra_knowledge_sequence_item_links',
      ])
    ).rows.map(row => row.indexdef);
    expect(indexes.join(' ')).not.toMatch(/md5\(ref\)|item_ref_prefix/);
    expect(indexes.join(' ')).toContain('("fromPageId", ref)');
    expect(indexes.join(' ')).toContain('("sequenceId", "itemId", ref)');
    expect(await legacy.getPage({ id: 'missing', read: 'all' })).toBeNull();
    vi.restoreAllMocks();
    await KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: false });
    oldCore();
    await legacy.verifyKnowledgeLimits();
    expect(legacy.knowledgeLimits).toBeUndefined();
    await expect(legacy.getPage({ id: 'missing', read: 'all' })).rejects.toMatchObject(incompatible);
    await expect(legacy.init()).rejects.toMatchObject(incompatible);
    expect((await pool.query(`SELECT "linkLimits" FROM ${state}`)).rows).toEqual([{ linkLimits: 'verified' }]);
  });
  it.each(['active', 'preparing', 'unexpected'])('refuses %s before reading data or changing tables', async phase => {
    await new KnowledgePG(config).init();
    await pool.query(`UPDATE ${state} SET "linkLimits"=$1`, [phase]);
    oldCore();
    const domain = new KnowledgePG(config);
    const statements = vi.spyOn(pool, 'query');
    const connections = vi.spyOn(pool, 'connect');
    const read = () => domain.getPage({ id: 'missing', read: 'all' });
    for (const call of [
      read,
      () => domain.lockPages(['x']),
      () => domain.sequences!.getSequence({ pageId: 'x' }),
      () => domain.importers!.listBindings(),
      () => domain.transaction(async () => {}),
      () => domain.init(),
      () => domain.dangerouslyReset(),
      () => domain.dangerouslyClearAll(),
      () => KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: true }),
    ]) {
      await expect((async () => call())()).rejects.toMatchObject(incompatible);
    }
    for (const [sql] of statements.mock.calls)
      expect(String(sql)).toMatch(/^\s*SELECT [\s\S]*?(pg_class|pg_index|mastra_knowledge_access_state)/i);
    expect(connections.mock.calls.length).toBe(statements.mock.calls.length);
  });
  it.each(['automatic', 'option', 'environment'])('checks %s initialization before global DDL', async mode => {
    await new KnowledgePG(config).init();
    oldCore();
    if (mode === 'environment') vi.stubEnv('MASTRA_DISABLE_STORAGE_INIT', 'true');
    const store = new PostgresStore({ ...config, id: 'admission', disableInit: mode === 'option' });
    expect(await store.getStore('memory')).toBeDefined();
    const queries = vi.spyOn(pool, 'query');
    const opens = vi.spyOn(pool, 'connect');
    await expect(store.getStore('knowledge')).rejects.toMatchObject(incompatible);
    await expect(store.initKnowledge()).rejects.toMatchObject(incompatible);
    expect(opens.mock.calls.length).toBe(queries.mock.calls.length);
  });
  it('refuses incomplete legacy schemas even if both link primary keys survive', async () => {
    oldCore();
    const legacy = new KnowledgePG(config);
    await legacy.init();
    await pool.query(`DROP TABLE ${schemaName}.mastra_knowledge_notes CASCADE`);
    await expect(legacy.init()).rejects.toMatchObject(incompatible);
  });
  it('preserves depth-eleven data and independent receipts when a legacy client tries to reset', async () => {
    const current = new KnowledgePG(config);
    await current.init();
    const provenance = { author: 'demo' };
    const { scope } = await current.materializeScope({
      address: 'org:demo',
      declaration: 'org:$id',
      name: 'Demo',
      provenance,
    });
    let parentId = scope.id;
    for (let n = 1; n <= 11; n++)
      parentId = (await current.createPage({ parentId, key: `p${n}`, name: `Page ${n}`, provenance })).id;
    await pool.query(`CREATE TABLE ${schemaName}.receipt_fixture AS SELECT 1 AS generation`);
    oldCore();
    await expect(new KnowledgePG(config).dangerouslyReset()).rejects.toMatchObject(incompatible);
    vi.restoreAllMocks();
    expect(await current.transaction(tx => tx.getPage({ id: parentId, read: 'all' }))).toMatchObject({
      name: 'Page 11',
    });
    expect((await pool.query(`SELECT * FROM ${schemaName}.receipt_fixture`)).rows).toEqual([{ generation: 1 }]);
  });
  it('refuses an unreadable catalog instead of inferring a fresh schema', async () => {
    oldCore();
    const domain = new KnowledgePG(config);
    vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('catalog unavailable'));
    await expect(domain.verifyKnowledgeLimits()).rejects.toMatchObject({ code: 'KNOWLEDGE_COMPATIBILITY_UNAVAILABLE' });
  });
});

describe('Knowledge setup lock waits', () => {
  it.each(['pages', 'notes', 'sequence_items', 'importer_nodes'])(
    'bounds waits on %s and succeeds after release',
    async suffix => {
      const table = `mastra_knowledge_${suffix}`;
      const initial = new KnowledgePG(config);
      await initial.init();
      await initial.importers!.init();
      const options = { ...config, knowledgeSetupLockTimeoutMs: 50 };
      const domain = new KnowledgePG(options);
      const setup = () => (suffix === 'importer_nodes' ? domain.importers!.init() : domain.init());
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query(`SELECT * FROM ${schemaName}.${table} LIMIT 1`);
        // Release even if a regression leaves ALTER TABLE waiting indefinitely.
        const start = Date.now();
        const watchdog = setTimeout(() => void reader.query('ROLLBACK'), 3000);
        try {
          await expect(setup()).rejects.toMatchObject({
            name: 'PgKnowledgeSetupLockTimeoutError',
            table,
            attempts: 3,
            cause: { code: '55P03' },
          });
          expect(Date.now() - start).toBeLessThan(3000);
        } finally {
          clearTimeout(watchdog);
        }
      } finally {
        await reader.query('ROLLBACK');
        reader.release();
      }
      await setup();
    },
    15000,
  );
});
