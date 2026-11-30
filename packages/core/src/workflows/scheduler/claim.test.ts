import { describe, expect, it } from 'vitest';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemorySchedulesStorage } from '../../storage/domains/schedules/inmemory';
import { claimDueSchedules } from './claim';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

async function storeWith(...schedules: { id: string; nextFireAt: number; status?: 'active' | 'paused' }[]) {
  const store = new InMemorySchedulesStorage({ db: new InMemoryDB() });
  for (const s of schedules) {
    await store.createSchedule({
      id: s.id,
      target: { type: 'workflow', workflowId: 'wf' },
      cron: '0 * * * *',
      status: s.status ?? 'active',
      nextFireAt: s.nextFireAt,
      createdAt: NOW,
      updatedAt: NOW,
    });
  }
  return store;
}

describe('claimDueSchedules', () => {
  it('claims due active schedules and advances them to the next fire', async () => {
    const store = await storeWith(
      { id: 'due', nextFireAt: NOW - 1000 },
      { id: 'later', nextFireAt: NOW + 60_000 },
      { id: 'paused', nextFireAt: NOW - 1000, status: 'paused' },
    );

    const claimed = await claimDueSchedules({ store, now: NOW });

    expect(claimed.map(c => c.schedule.id)).toEqual(['due']);
    expect(claimed[0]!.runId).toBe(`sched_due_${NOW - 1000}`);
    const row = await store.getSchedule('due');
    expect(row!.nextFireAt).toBe(Date.UTC(2026, 10, 30, 13, 0, 0));
    expect(row!.lastRunId).toBe(`sched_due_${NOW - 1000}`);
  });

  it('gives an occurrence to exactly one of two concurrent ticks', async () => {
    const store = await storeWith({ id: 'due', nextFireAt: NOW - 1000 });

    const [a, b] = await Promise.all([claimDueSchedules({ store, now: NOW }), claimDueSchedules({ store, now: NOW })]);

    expect(a.length + b.length).toBe(1);
  });

  it('reports a schedule whose cron cannot be read and keeps claiming the rest', async () => {
    const store = await storeWith({ id: 'ok', nextFireAt: NOW - 2000 });
    await store.createSchedule({
      id: 'broken',
      target: { type: 'workflow', workflowId: 'wf' },
      cron: 'not a cron',
      status: 'active',
      nextFireAt: NOW - 1000,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const errors: string[] = [];

    const claimed = await claimDueSchedules({ store, now: NOW, onError: (_e, s) => errors.push(s.id) });

    expect(claimed.map(c => c.schedule.id)).toEqual(['ok']);
    expect(errors).toEqual(['broken']);
  });
});
