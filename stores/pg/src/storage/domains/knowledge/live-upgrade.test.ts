import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

vi.setConfig({ testTimeout: 30000 });
const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const pool = new Pool({ connectionString });
const schemaName = 'knowledge_live_upgrade';
const config = { pool, schemaName };
const state = `${schemaName}.mastra_knowledge_access_state`;
const phase = async () =>
  (await pool.query(`select to_jsonb(s)->>'linkLimits' as phase from ${state} s where id='knowledge'`)).rows[0].phase;
async function activated() {
  await expect.poll(phase, { timeout: 10000 }).toBe('active');
  const fresh = new KnowledgePG(config);
  await fresh.verifyKnowledgeLimits();
  expect(fresh.knowledgeLimits?.pageDepth).toBe(100);
}
beforeEach(async () => {
  await pool.query(`drop schema if exists ${schemaName} cascade; create schema ${schemaName}`);
  await new KnowledgePG(config).init();
  await pool.query(`alter table ${state} drop column "linkLimits";
drop index ${schemaName}.mastra_knowledge_page_source_digest,${schemaName}.mastra_knowledge_page_unresolved_digest,${schemaName}.mastra_knowledge_page_target_digest,${schemaName}.mastra_knowledge_item_source_digest,${schemaName}.mastra_knowledge_item_ref_prefix;
alter table ${schemaName}.mastra_knowledge_page_links add primary key ("fromPageId",ref);
alter table ${schemaName}.mastra_knowledge_sequence_item_links add primary key ("sequenceId","itemId",ref)`);
});
afterAll(async () => {
  await pool.query(`drop schema if exists ${schemaName} cascade`);
  await pool.end();
});

it('opens without waiting for migration and keeps the opening handle at ten', async () => {
  const old = new KnowledgePG(config);
  await old.init();
  expect(old.knowledgeLimits).toBeUndefined();
  await activated();
  await old.verifyKnowledgeLimits();
  expect(old.knowledgeLimits).toBeUndefined();
});
it('lets the initiating store open but waits for the transactional build on a second init', async () => {
  // Pause just before activation so the test observes lock ownership, not elapsed time.
  await pool.query(`alter table ${state} add column "linkLimits" text default 'legacy';
    create function ${schemaName}.pause_build() returns trigger language plpgsql as $$begin
      perform set_config('lock_timeout','15s',true);
      perform pg_advisory_xact_lock(hashtext('${schemaName}:pause'));
      return new;
    end$$;
    create trigger pause_build before update on ${state} for each row when (new."linkLimits"='verified')
    execute function ${schemaName}.pause_build()`);
  const holder = await pool.connect();
  const second = new KnowledgePG(config);
  let opening: Promise<void> | undefined;
  try {
    await holder.query(`begin; select pg_advisory_xact_lock(hashtext('${schemaName}:pause'))`);
    const waiting = async (key: string) =>
      (
        await pool.query(
          `select 1 from pg_locks where locktype='advisory' and not granted and objid=hashtext($1)::oid`,
          [key],
        )
      ).rowCount;
    const first = new KnowledgePG(config);
    await first.init();
    expect(first.knowledgeLimits).toBeUndefined();
    await expect.poll(() => waiting(`${schemaName}:pause`), { timeout: 5000 }).toBe(1);
    opening = second.init();
    await expect.poll(() => waiting(`mastra-knowledge-schema:${schemaName}`), { timeout: 5000 }).toBe(1);
  } finally {
    await holder.query('commit');
    holder.release();
    await opening;
  }
  expect(await phase()).toBe('active');
  expect(second.knowledgeLimits?.pageDepth).toBe(100);
});
it('resumes an interrupted concurrent build without replacing a valid index', async () => {
  await pool.query(
    `alter table ${state} add column "linkLimits" text default 'preparing';create unique index mastra_knowledge_page_source_digest on ${schemaName}.mastra_knowledge_page_links ("fromPageId",md5(ref))`,
  );
  const oid = async () =>
    (await pool.query(`select '${schemaName}.mastra_knowledge_page_source_digest'::regclass::oid as oid`)).rows[0].oid;
  const original = await oid();
  await new KnowledgePG(config).init();
  await activated();
  expect(await oid()).toBe(original);
});
it('respects opt-out and disableInit until explicitly enabled', async () => {
  await new KnowledgePG({ ...config, autoMigrateKnowledgeLinkIndexes: false }).init();
  const open = (autoMigrateKnowledgeLinkIndexes?: boolean) =>
    new PostgresStore({ ...config, id: 'legacy', disableInit: true, autoMigrateKnowledgeLinkIndexes }).getStore(
      'knowledge',
    );
  expect((await open())?.knowledgeLimits).toBeUndefined();
  await delay(500);
  expect(await phase()).toBeNull();
  await open(true);
  await activated();
});
it('backs off on a reader lock and releases queued readers before retrying', async () => {
  const holder = await pool.connect();
  try {
    await holder.query(`begin; lock table ${state} in access share mode`);
    await new KnowledgePG({ ...config, autoMigrateKnowledgeLinkIndexes: true }).verifyKnowledgeLimits();
    await expect
      .poll(
        async () =>
          (await pool.query(`select count(*)::int n from pg_locks where relation='${state}'::regclass and not granted`))
            .rows[0].n,
        { interval: 10, timeout: 3000 },
      )
      .toBe(1);
    const start = performance.now();
    expect(await phase()).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  } finally {
    await holder.query('rollback');
    holder.release();
  }
  await activated();
});
it('elects one migrator across two processes', async () => {
  await pool.query(
    `alter table ${state} add column "linkLimits" text default 'legacy';create table ${schemaName}.starts(pid int);create function ${schemaName}.observe() returns trigger language plpgsql as $$begin insert into ${schemaName}.starts values(pg_backend_pid());perform pg_sleep(0.4);return new;end$$;create trigger observe before update on ${state} for each row when (new."linkLimits"='preparing') execute function ${schemaName}.observe()`,
  );
  const workers = Array.from({ length: 2 }, () =>
    fork(new URL('./live-open.fixture.mts', import.meta.url), [schemaName], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, KNOWLEDGE_PG_URL: connectionString },
    }),
  );
  try {
    await Promise.all(workers.map(w => once(w, 'message')));
    const opened = workers.map(w => once(w, 'message'));
    for (const w of workers) w.send('open');
    await Promise.all(opened);
    await activated();
    expect((await pool.query(`select * from ${schemaName}.starts`)).rowCount).toBe(1);
  } finally {
    for (const w of workers) if (w.connected) w.send('close');
  }
});

for (const mode of [undefined, 'concurrent'] as const) {
  it(`uses only ${mode ?? 'transaction-scoped'} build statements on initialization`, async () => {
    const writer = new Pool({ connectionString });
    const queries: Array<() => string[]> = [];
    writer.on('connect', client => {
      const query = vi.spyOn(client, 'query');
      queries.push(() => query.mock.calls.map(args => String(args[0])));
    });
    try {
      await new PostgresStore({
        id: 'mode',
        disableInit: true,
        pool: writer,
        schemaName,
        knowledgeLinkIndexBuild: mode,
      }).initKnowledge();
      await activated();
      const sql = queries.flatMap(read => read()).join('\n');
      if (mode === 'concurrent') {
        expect(sql).toContain('pg_try_advisory_lock(');
        expect(sql).toContain('INDEX CONCURRENTLY');
      } else {
        expect(sql).toContain('pg_try_advisory_xact_lock(');
        expect(sql).not.toMatch(/pg_(try_)?advisory_lock\(|INDEX CONCURRENTLY/);
        expect(sql).toContain("set_config('lock_timeout', $1, true)");
      }
    } finally {
      await writer.end();
    }
  });
}

it('rolls back replacement indexes and activation together on an interrupted build', async () => {
  await pool.query(`alter table ${state} add column "linkLimits" text default 'legacy';
    create function ${schemaName}.interrupt() returns trigger language plpgsql as $$begin raise exception 'interrupted'; end$$;
    create trigger interrupt before update on ${state} for each row when (new."linkLimits"='verified') execute function ${schemaName}.interrupt()`);
  await expect(KnowledgePG.migrateKnowledgeLinkIndexes(config, { activate: true })).rejects.toThrow('interrupted');
  expect(await phase()).toBe('legacy');
  expect(
    (await pool.query(`select to_regclass('${schemaName}.mastra_knowledge_page_source_digest') as replacement`)).rows[0]
      .replacement,
  ).toBeNull();
  await pool.query(`drop trigger interrupt on ${state}`);
  await new KnowledgePG(config).init();
  await activated();
});

// Point both URLs at the same database, with transaction pooling on the second one.
it.runIf(process.env.KNOWLEDGE_PGBOUNCER_URL)(
  'leaves no session locks on transaction-mode PgBouncer after competing opens',
  async () => {
    const pooled = new Pool({ connectionString: process.env.KNOWLEDGE_PGBOUNCER_URL });
    try {
      await Promise.all([1, 2].map(() => new KnowledgePG({ pool: pooled, schemaName }).init()));
      await activated();
      const locks = await pool.query(
        `select pid from pg_locks where locktype='advisory' and classid=hashtext('knowledge-link-upgrade')::oid and objid=hashtext($1)::oid and objsubid=2`,
        [schemaName],
      );
      expect(locks.rows).toEqual([]);
    } finally {
      await pooled.end();
    }
  },
);
