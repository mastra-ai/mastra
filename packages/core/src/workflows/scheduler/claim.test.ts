import { describe, expect, it } from 'vitest';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import type { SchedulesStorage } from '../../storage/domains/schedules/base';
import { InMemorySchedulesStorage } from '../../storage/domains/schedules/inmemory';
import { runScheduleTick } from './claim';
import type { DueScheduleFire } from './claim';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function add(
  store: SchedulesStorage,
  s: { id: string; nextFireAt: number; status?: 'active' | 'paused'; cron?: string },
) {
  await store.createSchedule({
    id: s.id,
    target: { type: 'workflow', workflowId: 'wf' },
    cron: s.cron ?? '0 * * * *',
    status: s.status ?? 'active',
    nextFireAt: s.nextFireAt,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

/** A tenant's view: the external tick only ever fires tenant rows. */
const tenantStore = () => new InMemorySchedulesStorage({ db: new InMemoryDB() }).forTenant('t');

const failOnError = (error: unknown) => {
  throw error;
};

function recorder() {
  const fires: DueScheduleFire[] = [];
  return { fires, dispatch: async (fire: DueScheduleFire) => void fires.push(fire) };
}

describe('runScheduleTick', () => {
  it('dispatches due active schedules and advances them to the next fire', async () => {
    const store = tenantStore();
    await add(store, { id: 'due', nextFireAt: NOW - 1000 });
    await add(store, { id: 'later', nextFireAt: NOW + 60_000 });
    await add(store, { id: 'paused', nextFireAt: NOW - 1000, status: 'paused' });
    const { fires, dispatch } = recorder();

    const fired = await runScheduleTick({ store, now: NOW, dispatch, onError: failOnError });

    expect(fires.map(f => f.schedule.id)).toEqual(['due']);
    expect(fired.map(f => f.runId)).toEqual([`sched@t/due_${NOW - 1000}`]);
    const row = await store.getSchedule('due');
    expect(row!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 13, 0, 0));
  });

  it('leaves a schedule due when its dispatch fails', async () => {
    const store = tenantStore();
    await add(store, { id: 'due', nextFireAt: NOW - 1000 });
    const errors: string[] = [];

    await runScheduleTick({
      store,
      now: NOW,
      dispatch: async () => {
        throw new Error('queue down');
      },
      onError: (_e, s) => errors.push(s.id),
    });

    expect(errors).toEqual(['due']);
    expect((await store.getSchedule('due'))!.nextFireAt).toBe(NOW - 1000);
  });

  it('advances an occurrence once across concurrent ticks, with the same run id', async () => {
    const store = tenantStore();
    await add(store, { id: 'due', nextFireAt: NOW - 1000 });
    const { fires, dispatch } = recorder();

    const [a, b] = await Promise.all([
      runScheduleTick({ store, now: NOW, dispatch, onError: failOnError }),
      runScheduleTick({ store, now: NOW, dispatch, onError: failOnError }),
    ]);

    expect(a.length + b.length).toBe(1);
    expect(new Set(fires.map(f => f.runId)).size).toBe(1);
  });

  it('never fires a schedule without a tenant, even from a store that ignores the tenants option', async () => {
    const store = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(store, { id: 'workflow-schedule', nextFireAt: NOW - 5000 });
    const listDue = store.listDueSchedules.bind(store);
    store.listDueSchedules = (now, limit) => listDue(now, limit);
    const { fires, dispatch } = recorder();
    expect(await runScheduleTick({ store, now: NOW, dispatch, onError: failOnError })).toEqual([]);
    expect(fires).toEqual([]);
    expect((await store.getSchedule('workflow-schedule'))?.nextFireAt).toBe(NOW - 5000);
  });

  it('leaves schedules without a tenant to the in-process Scheduler, even when they are due first', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(root, { id: 'workflow-schedule', nextFireAt: NOW - 5000 });
    await add(root.forTenant('t'), { id: 'daily', nextFireAt: NOW - 1000 });
    const { fires, dispatch } = recorder();

    await runScheduleTick({ store: root, now: NOW, limit: 1, dispatch, onError: failOnError });

    expect(fires.map(f => `${f.schedule.tenantId}/${f.schedule.id}`)).toEqual(['t/daily']);
    expect((await root.getSchedule('workflow-schedule'))!.nextFireAt).toBe(NOW - 5000);
  });

  it('reports a schedule whose cron cannot be read without dispatching it', async () => {
    const store = tenantStore();
    await add(store, { id: 'ok', nextFireAt: NOW - 2000 });
    await add(store, { id: 'broken', nextFireAt: NOW - 1000, cron: 'not a cron' });
    const errors: string[] = [];
    const { fires, dispatch } = recorder();

    await runScheduleTick({ store, now: NOW, dispatch, onError: (_e, s) => errors.push(s.id) });

    expect(fires.map(f => f.schedule.id)).toEqual(['ok']);
    expect(errors).toEqual(['broken']);
  });

  it('claims every tenant from the root store and keeps tenants apart', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    const a = root.forTenant('org_a:p1');
    const b = root.forTenant('org_b:p2');
    await add(a, { id: 'daily', nextFireAt: NOW - 1000 });
    await add(b, { id: 'daily', nextFireAt: NOW - 1000, cron: '30 * * * *' });
    const { fires, dispatch } = recorder();

    await runScheduleTick({ store: root, now: NOW, dispatch, onError: failOnError });

    expect(fires.map(f => f.schedule.tenantId).sort()).toEqual(['org_a:p1', 'org_b:p2']);
    expect((await a.getSchedule('daily'))!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 13, 0, 0));
    expect((await b.getSchedule('daily'))!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 12, 30, 0));
    expect(await root.getSchedule('daily')).toBeNull();
    expect(await root.listSchedules()).toEqual([]);
    await b.deleteSchedule('daily');
    expect(await a.getSchedule('daily')).not.toBeNull();
  });

  it('gives equal schedules in two tenants different run ids', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(root.forTenant('org_a:p1'), { id: 'daily', nextFireAt: NOW - 1000 });
    await add(root.forTenant('org_b:p2'), { id: 'daily', nextFireAt: NOW - 1000 });
    await add(root, { id: 'daily', nextFireAt: NOW - 1000 });
    const { fires, dispatch } = recorder();

    await runScheduleTick({ store: root, now: NOW, dispatch, onError: failOnError });

    const runIds = fires.map(f => f.runId);
    expect(new Set(runIds).size).toBe(2);
    expect(runIds).not.toContain(`sched_daily_${NOW - 1000}`);
  });

  it("clears only a tenant's own rows from its view", async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    const a = root.forTenant('org_a:p1');
    const b = root.forTenant('org_b:p2');
    await add(a, { id: 'daily', nextFireAt: NOW });
    await add(b, { id: 'daily', nextFireAt: NOW });

    await a.dangerouslyClearAll();

    expect(await a.getSchedule('daily')).toBeNull();
    expect(await b.getSchedule('daily')).not.toBeNull();
  });

  it("clears a tenant's history without spreading the rest, even when it is huge", async () => {
    const db = new InMemoryDB();
    const root = new InMemorySchedulesStorage({ db });
    const a = root.forTenant('org_a:p1');
    const base = {
      scheduleId: 'daily',
      runId: null,
      scheduledFireAt: NOW,
      actualFireAt: NOW,
      outcome: 'published' as const,
    };
    for (let i = 0; i < 300_000; i++) {
      db.scheduleTriggers.push({ ...base, id: `t${i}`, tenantId: i % 3 ? 'org_b:p2' : 'org_a:p1' });
    }

    await a.dangerouslyClearAll();

    expect(db.scheduleTriggers).toHaveLength(200_000);
    expect(db.scheduleTriggers.every(row => row.tenantId === 'org_b:p2')).toBe(true);
    expect(db.scheduleTriggers[0]!.id).toBe('t1');
  });

  it('keeps tenants apart when a tenant id contains the key separator', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(root.forTenant('a'), { id: 'b\u0000c', nextFireAt: NOW });
    await add(root.forTenant('a\u0000b'), { id: 'c', nextFireAt: NOW });

    expect((await root.forTenant('a').getSchedule('b\u0000c'))!.tenantId).toBe('a');
    expect((await root.forTenant('a\u0000b').getSchedule('c'))!.tenantId).toBe('a\u0000b');
  });

  it("never reaches a tenant's row through a root lookup, and lets root and tenant share an id", async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(root.forTenant('acme'), { id: 'daily', nextFireAt: NOW });
    await add(root, { id: 'acme/daily', nextFireAt: NOW });

    for (const guess of ['acme\u0000daily', 'acme/daily', 'tenant:acme/daily', 'root:tenant:acme/daily']) {
      expect((await root.getSchedule(guess))?.tenantId).toBeUndefined();
    }
    expect((await root.forTenant('acme').getSchedule('daily'))!.tenantId).toBe('acme');
  });

  it('never moves a row to another tenant through a patch', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    const a = root.forTenant('org_a:p1');
    const b = root.forTenant('org_b:p2');
    await add(a, { id: 'daily', nextFireAt: NOW });
    const patch = { tenantId: 'org_b:p2', cron: '5 * * * *' } as Parameters<typeof a.updateSchedule>[1];

    expect((await a.updateSchedule('daily', patch)).tenantId).toBe('org_a:p1');
    expect(await b.listSchedules()).toEqual([]);
    await b.dangerouslyClearAll();
    expect((await a.getSchedule('daily'))!.cron).toBe('5 * * * *');
  });

  it('returns only its own rows on a tenant view, even when asked for unscoped rows', async () => {
    const root = new InMemorySchedulesStorage({ db: new InMemoryDB() });
    await add(root, { id: 'root', nextFireAt: NOW });
    await add(root.forTenant('t'), { id: 'mine', nextFireAt: NOW });

    const due = await root.forTenant('t').listDueSchedules(NOW, 10, { unscoped: true });
    expect(due.map(s => s.id)).toEqual(['mine']);
    expect((await root.listDueSchedules(NOW, 10, { unscoped: true })).map(s => s.id)).toEqual(['root']);
  });
});
