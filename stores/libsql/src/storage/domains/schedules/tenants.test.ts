import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { runScheduleTick } from '@mastra/core/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SchedulesLibSQL } from './index';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

describe('SchedulesLibSQL tenants', () => {
  // A file database: libsql opens a separate connection for write
  // transactions, which would not see a `:memory:` database.
  const dir = mkdtempSync(join(tmpdir(), 'libsql-tenants-'));
  const client = createClient({ url: `file:${join(dir, 'mastra.db')}` });
  const root = new SchedulesLibSQL({ client });

  beforeAll(async () => {
    await root.init();
  });
  afterAll(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const add = (store: ReturnType<SchedulesLibSQL['forTenant']>, cron: string) =>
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

  const create = (store: ReturnType<SchedulesLibSQL['forTenant']>, id: string) =>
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

  const fire = (store: ReturnType<SchedulesLibSQL['forTenant']>, id: string, at: number) =>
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
    // LibSQL inserts replace, as for rows without a tenant: one row per id per tenant.
    await fire(p, 'occurrence-1', NOW + 1);
    expect((await p.listTriggers('daily')).map(t => t.actualFireAt)).toEqual([NOW + 1]);
    expect(await q.listTriggers('daily')).toHaveLength(1);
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

  it('keeps rows without a tenant working as before', async () => {
    await create(root, 'plain');
    expect((await root.getSchedule('plain'))!.tenantId).toBeUndefined();
    expect((await root.updateSchedule('plain', { cron: '5 * * * *' })).cron).toBe('5 * * * *');
    expect((await root.listDueSchedules(NOW + 1, 100, { unscoped: true })).map(s => s.id)).toContain('plain');
    const row = await client.execute({
      sql: 'SELECT id, tenant_id, tenant_key FROM mastra_schedules WHERE id = ?',
      args: ['plain'],
    });
    expect(row.rows[0]).toMatchObject({ id: 'plain', tenant_id: null, tenant_key: null });
  });
});
