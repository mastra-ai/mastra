import { runScheduleTick } from '@mastra/core/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SchedulesPG } from '.';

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
});
