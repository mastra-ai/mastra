import { TABLE_SCHEDULES } from '@mastra/core/storage';
import { runScheduleTick } from '@mastra/core/workflows';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SchedulesPG } from './index';

const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const schemaName = `sched_tenants_${Date.now()}`;

describe('SchedulesPG tenants', () => {
  const root = new SchedulesPG({ connectionString, schemaName });

  beforeAll(async () => {
    await root.init();
  });
  afterAll(async () => {
    await root.dangerouslyClearAll();
  });

  const add = (store: ReturnType<SchedulesPG['forTenant']>, cron: string) =>
    store.createSchedule({
      id: 'daily',
      target: { type: 'workflow', workflowId: 'wf' },
      cron,
      status: 'active',
      nextFireAt: NOW - 1000,
      createdAt: NOW,
      updatedAt: NOW,
    });

  it('keeps tenants apart and claims all of them from the root store', async () => {
    const a = root.forTenant('org_a:p1');
    const b = root.forTenant('org_b:p2');
    expect((await add(a, '0 * * * *')).tenantId).toBe('org_a:p1');
    await add(b, '30 * * * *');
    await a.recordTrigger({
      scheduleId: 'daily',
      runId: 'r',
      scheduledFireAt: NOW,
      actualFireAt: NOW,
      outcome: 'published',
      triggerKind: 'schedule-fire',
    });

    expect((await a.listSchedules()).map(s => s.cron)).toEqual(['0 * * * *']);
    expect(await root.listSchedules()).toEqual([]);
    expect(await root.getSchedule('daily')).toBeNull();
    expect(await b.listTriggers('daily')).toEqual([]);
    expect((await a.listTriggers('daily'))[0]!.scheduleId).toBe('daily');

    const fires: string[] = [];
    await runScheduleTick({
      store: root,
      now: NOW,
      dispatch: async f => void fires.push(`${f.schedule.tenantId}/${f.schedule.id}`),
      onError: error => {
        throw error;
      },
    });
    expect(fires.sort()).toEqual(['org_a:p1/daily', 'org_b:p2/daily']);
    expect((await a.getSchedule('daily'))!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 13, 0, 0));
    expect((await b.getSchedule('daily'))!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 12, 30, 0));

    await b.deleteSchedule('daily');
    expect(await a.getSchedule('daily')).not.toBeNull();
    expect(await a.listDueSchedules(NOW + 3_600_000)).toHaveLength(1);
  });

  const create = (store: ReturnType<SchedulesPG['forTenant']>, id: string) =>
    store.createSchedule({
      id,
      target: { type: 'workflow', workflowId: 'wf' },
      cron: '0 * * * *',
      status: 'active',
      nextFireAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    });

  it('keeps slash-bearing tenants and ids apart', async () => {
    const a = root.forTenant('a');
    const ab = root.forTenant('a/b');
    await create(a, 'b/daily');
    await create(ab, 'daily');

    expect((await a.getSchedule('b/daily'))!.tenantId).toBe('a');
    expect((await ab.getSchedule('daily'))!.tenantId).toBe('a/b');
    expect(await a.getSchedule('daily')).toBeNull();
    expect(await root.getSchedule('a/b/daily')).toBeNull();

    await ab.deleteSchedule('daily');
    expect(await a.getSchedule('b/daily')).not.toBeNull();
  });

  it('lets a tenant reuse an id that a root schedule holds with a slash', async () => {
    await create(root, 'k/daily');
    const k = root.forTenant('k');
    await create(k, 'daily');
    expect((await root.getSchedule('k/daily'))!.tenantId).toBeUndefined();
    expect((await k.getSchedule('daily'))!.tenantId).toBe('k');
  });

  it("clears only a tenant's own rows from its view", async () => {
    const x = root.forTenant('clear_x');
    const y = root.forTenant('clear_y');
    await create(x, 'daily');
    await create(y, 'daily');

    await x.dangerouslyClearAll();

    expect(await x.getSchedule('daily')).toBeNull();
    expect(await y.getSchedule('daily')).not.toBeNull();
  });

  const fire = (store: ReturnType<SchedulesPG['forTenant']>, id: string, at: number) =>
    store.recordTrigger({
      id,
      scheduleId: 'daily',
      runId: null,
      scheduledFireAt: at,
      actualFireAt: at,
      outcome: 'skipped',
      triggerKind: 'schedule-fire',
    });

  it('lets independent tenants record the same explicit trigger id', async () => {
    const p = root.forTenant('trig_p');
    const q = root.forTenant('trig_q');
    await fire(p, 'occurrence-1', NOW);
    await fire(q, 'occurrence-1', NOW);
    expect((await p.listTriggers('daily')).map(t => t.id)).toEqual(['occurrence-1']);
    expect((await q.listTriggers('daily')).map(t => t.id)).toEqual(['occurrence-1']);
    await expect(fire(p, 'occurrence-1', NOW)).rejects.toThrow();
  });

  it("refuses to prune from a tenant view, leaving other tenants' history", async () => {
    const old = root.forTenant('prune_old');
    const other = root.forTenant('prune_other');
    await fire(old, 'old-1', 1);
    await fire(other, 'other-1', 1);
    await expect(old.prune({ triggers: { maxAge: 1000 } })).rejects.toThrow(/root store/);
    expect(await other.listTriggers('daily')).toHaveLength(1);
  });

  it('returns only its own rows on a tenant view, even when asked for unscoped rows', async () => {
    const u = root.forTenant('unscoped_u');
    await create(u, 'due');
    const due = await u.listDueSchedules(NOW + 1, 100, { unscoped: true });
    expect(due.map(s => [s.tenantId, s.id])).toEqual([['unscoped_u', 'due']]);
  });

  it('lists only tenant rows from the root when asked, before the limit', async () => {
    await root.createSchedule({
      id: 'tenants_only_root',
      target: { type: 'workflow', workflowId: 'wf' },
      cron: '0 * * * *',
      status: 'active',
      nextFireAt: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const due = await root.listDueSchedules(NOW + 1, 1, { tenants: true });
    expect(due).toHaveLength(1);
    expect(due[0]!.tenantId).toBeDefined();
    await root.deleteSchedule('tenants_only_root');
  });
});

describe('SchedulesPG upgrade', () => {
  it('adds tenant columns to tables made before tenants, and never lets an old root id block a tenant', async () => {
    const schema = `sched_up_${Date.now()}`;
    const db = new Pool({ connectionString });
    const none = (sql: string, values?: unknown[]) => db.query(sql, values);
    // A schedules table as an older release created it: no tenant columns, and
    // a root id that looks like any tenant key a store might choose.
    await none(`CREATE SCHEMA "${schema}"`);
    await none(`CREATE TABLE "${schema}"."${TABLE_SCHEDULES}" (
      id text PRIMARY KEY, target jsonb NOT NULL, cron text NOT NULL, timezone text, status text NOT NULL,
      next_fire_at bigint NOT NULL, last_fire_at bigint, last_run_id text, created_at bigint NOT NULL,
      updated_at bigint NOT NULL, metadata jsonb, owner_type text, owner_id text)`);
    await none(
      `INSERT INTO "${schema}"."${TABLE_SCHEDULES}" (id, target, cron, status, next_fire_at, created_at, updated_at)
       VALUES ($1, '{"type":"workflow","workflowId":"wf"}', '0 * * * *', 'active', $2, $2, $2)`,
      ['\u001fk/daily', NOW],
    );
    const store = new SchedulesPG({ connectionString, schemaName: schema });
    try {
      await store.init();
      const k = store.forTenant('k');
      await k.createSchedule({
        id: 'daily',
        target: { type: 'workflow', workflowId: 'wf' },
        cron: '0 * * * *',
        status: 'active',
        nextFireAt: NOW + 3_600_000,
        createdAt: NOW,
        updatedAt: NOW,
      });
      expect((await store.getSchedule('\u001fk/daily'))!.tenantId).toBeUndefined();
      expect((await k.getSchedule('daily'))!.tenantId).toBe('k');
      expect((await store.listDueSchedules(NOW + 1, 10, { unscoped: true })).map(s => s.id)).toEqual(['\u001fk/daily']);
    } finally {
      await none(`DROP SCHEMA "${schema}" CASCADE`);
      await db.end();
    }
  });
});
