import { coreFeatures } from '@mastra/core/features';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PoolAdapter } from '../../client';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { runKnowledgeSetup } from './setup';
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
    // Every statement on every connection, including the bounded setup transaction.
    const statements = vi.spyOn(Client.prototype, 'query');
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
    expect(statements).toHaveBeenCalled();
    for (const [sql] of statements.mock.calls)
      expect(String(sql)).toMatch(
        /^\s*(SELECT [\s\S]*?(pg_class|pg_index|mastra_knowledge_access_state)|BEGIN|ROLLBACK|SET LOCAL lock_timeout = \d+)/i,
      );
  });
  it.each(['automatic', 'option', 'environment'])('checks %s initialization before global DDL', async mode => {
    await new KnowledgePG(config).init();
    oldCore();
    if (mode === 'environment') vi.stubEnv('MASTRA_DISABLE_STORAGE_INIT', 'true');
    const store = new PostgresStore({ ...config, id: 'admission', disableInit: mode === 'option' });
    expect(await store.getStore('memory')).toBeDefined();
    const statements = vi.spyOn(Client.prototype, 'query');
    await expect(store.getStore('knowledge')).rejects.toMatchObject(incompatible);
    await expect(store.initKnowledge()).rejects.toMatchObject(incompatible);
    expect(statements).toHaveBeenCalled();
    for (const [sql] of statements.mock.calls)
      expect(String(sql)).toMatch(
        /^\s*(SELECT [\s\S]*?(pg_class|pg_index|mastra_knowledge_access_state)|BEGIN|ROLLBACK|SET LOCAL lock_timeout = \d+)/i,
      );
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
    // Fail the catalog read itself, on whichever connection runs it.
    const query = Client.prototype.query;
    let failed = false;
    vi.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
      if (!failed && /pg_class/.test(String(args[0]))) {
        failed = true;
        const error = new Error('catalog unavailable');
        // pg.Pool#query passes a callback; direct clients use the promise.
        const callback = args.find(arg => typeof arg === 'function');
        if (callback) return void callback(error);
        return Promise.reject(error);
      }
      return (query as (...a: any[]) => any).apply(this, args);
    } as any);
    await expect(domain.verifyKnowledgeLimits()).rejects.toMatchObject({ code: 'KNOWLEDGE_COMPATIBILITY_UNAVAILABLE' });
  });
});

describe('Knowledge setup lock waits', () => {
  it('opens during a link migration using the same schema through search_path', async () => {
    oldCore();
    await new KnowledgePG(config).init();
    vi.restoreAllMocks();
    const links = `${schemaName}.mastra_knowledge_page_links`;
    const items = `${schemaName}.mastra_knowledge_sequence_item_links`;
    await pool.query(
      `INSERT INTO ${links} ("fromPageId",ref,count) SELECT 'page', i::text, 1 FROM generate_series(1,1000) i`,
    );
    const client = new PoolAdapter(pool);
    // Pin search_path to this transaction even on a transaction pooler. The migration's
    // BEGIN joins the open transaction; its COMMIT or ROLLBACK ends it.
    vi.spyOn(client, 'connect').mockImplementationOnce(async () => {
      const session = await pool.connect();
      await session.query(`BEGIN; SET LOCAL search_path TO ${schemaName}`);
      return session;
    });
    const holder = await pool.connect();
    const second = new KnowledgePG({ ...config, autoMigrateKnowledgeLinkIndexes: false });
    let waitedOnLinks = false;
    let migration: Promise<void> | undefined;
    let opening: Promise<void> | undefined;
    try {
      // Pause item index creation after the migration has locked the page links.
      await holder.query(`BEGIN; LOCK TABLE ${items} IN ROW EXCLUSIVE MODE`);
      migration = KnowledgePG.migrateKnowledgeLinkIndexes({ client }, { activate: true, lockTimeoutMs: 10000 });
      const waiting = async (condition: string) =>
        (await holder.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND (${condition})`)).rowCount;
      await expect.poll(() => waiting(`relation='${items}'::regclass`), { timeout: 3000 }).toBe(1);
      opening = second.init();
      await expect
        .poll(
          () =>
            waiting(
              `relation='${links}'::regclass OR (locktype='advisory' AND objid=hashtext('mastra-knowledge-schema:${schemaName}')::oid)`,
            ),
          { timeout: 3000 },
        )
        .toBe(1);
      waitedOnLinks = !!(await waiting(`relation='${links}'::regclass`));
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await Promise.allSettled([opening, migration]);
    }
    await opening;
    await migration;
    expect(waitedOnLinks).toBe(false);
    expect(second.knowledgeLimits?.pageDepth).toBe(100);
    expect((await pool.query(`SELECT count(*) FROM ${links}`)).rows[0].count).toBe('1000');
  }, 15000);

  it('retries whole setup transactions on deadlock and bounds repeated failures', async () => {
    const db = new PoolAdapter(pool);
    const attempts = vi.spyOn(db, 'tx');
    const failure = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    attempts.mockRejectedValueOnce(failure);
    await expect(runKnowledgeSetup(db, 2000, async () => 'ready')).resolves.toBe('ready');
    expect(attempts).toHaveBeenCalledTimes(2);
    attempts.mockClear().mockRejectedValue(failure);
    await expect(runKnowledgeSetup(db, 2000, async () => {})).rejects.toMatchObject({
      name: 'PgKnowledgeSetupLockTimeoutError',
      attempts: 3,
      cause: failure,
    });
    expect(attempts).toHaveBeenCalledTimes(3);
  });

  const opens = {
    domain: () => new KnowledgePG({ ...config, knowledgeSetupLockTimeoutMs: 50 }).init(),
    verify: () => new KnowledgePG({ ...config, knowledgeSetupLockTimeoutMs: 50 }).verifyKnowledgeLimits(),
    store: () =>
      new PostgresStore({
        ...config,
        id: 'legacy-wait',
        disableInit: true,
        knowledgeSetupLockTimeoutMs: 50,
      }).initKnowledge(),
    current: () =>
      new PostgresStore({
        ...config,
        id: 'current-wait',
        disableInit: true,
        knowledgeSetupLockTimeoutMs: 50,
      }).getStore('knowledge'),
  };
  it.each(['domain', 'store', 'verify', 'current'] as const)(
    'bounds %s layout checks queued behind another opener',
    async open => {
      if (open !== 'current') oldCore();
      await new KnowledgePG(config).init();
      const reader = await pool.connect();
      const waiter = await pool.connect();
      let queued: Promise<unknown> | undefined;
      try {
        await reader.query('BEGIN');
        await reader.query(`SELECT * FROM ${state} LIMIT 1`);
        await waiter.query('BEGIN');
        queued = waiter.query(`LOCK TABLE ${state} IN ACCESS EXCLUSIVE MODE`);
        await expect
          .poll(async () => (await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0].n)
          .toBeGreaterThan(0);
        const start = Date.now();
        const watchdog = setTimeout(
          () =>
            void reader
              .query('ROLLBACK')
              .then(() => queued)
              .then(() => waiter.query('ROLLBACK')),
          3000,
        );
        try {
          await expect(opens[open]()).rejects.toMatchObject({
            name: 'PgKnowledgeSetupLockTimeoutError',
            attempts: 3,
            cause: { code: '55P03' },
          });
          expect(Date.now() - start).toBeLessThan(3000);
        } finally {
          clearTimeout(watchdog);
        }
      } finally {
        await reader.query('ROLLBACK');
        await queued;
        await waiter.query('ROLLBACK');
        reader.release();
        waiter.release();
      }
      await opens[open]();
    },
    15000,
  );

  it.each([
    ['pages', 'occurredAt'],
    ['notes', 'noteRecord'],
    ['sequence_items', 'placementIdentity'],
    ['importer_nodes', 'fingerprint'],
  ])(
    'bounds waits to add a missing column to %s and succeeds after release',
    async (suffix, column) => {
      const table = `mastra_knowledge_${suffix}`;
      const initial = new KnowledgePG(config);
      await initial.init();
      await initial.importers!.init();
      // Setup waits only for a table it has something to add to.
      await pool.query(`ALTER TABLE ${schemaName}.${table} DROP COLUMN "${column}"`);
      const store = new PostgresStore({
        ...config,
        id: 'lock-wait',
        disableInit: true,
        knowledgeSetupLockTimeoutMs: 50,
      });
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query(`SELECT * FROM ${schemaName}.${table} LIMIT 1`);
        // Release even if a regression leaves ALTER TABLE waiting indefinitely.
        const start = Date.now();
        const watchdog = setTimeout(() => void reader.query('ROLLBACK'), 3000);
        try {
          await expect(store.initKnowledge()).rejects.toMatchObject({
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
      await store.initKnowledge();
    },
    15000,
  );
});
