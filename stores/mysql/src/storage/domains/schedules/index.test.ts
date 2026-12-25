import { randomUUID } from 'node:crypto';
import type { Schedule, SchedulesStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MySQLStore } from '../../index';

describe('MySQL schedules', () => {
  const store = new MySQLStore({
    id: 'schedules-update',
    host: process.env.MYSQL_HOST || 'localhost',
    port: Number(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER || 'mastra',
    password: process.env.MYSQL_PASSWORD || 'mastra',
    allowPublicKeyRetrieval: true,
    database: process.env.MYSQL_DB || 'mastra',
  });
  let schedules: SchedulesStorage;

  beforeAll(async () => {
    await store.init();
    schedules = (await store.getStore('schedules'))!;
  });

  afterAll(() => store.close());

  it('runs an edited schedule with its new input', async () => {
    const now = Date.now();
    const schedule: Schedule = {
      id: `schedule-${randomUUID()}`,
      target: { type: 'workflow', workflowId: 'report', inputData: { region: 'eu' } },
      cron: '0 9 * * *',
      status: 'active',
      nextFireAt: now + 60_000,
      createdAt: now,
      updatedAt: now,
    };
    await schedules.createSchedule(schedule);
    const target: Schedule['target'] = { type: 'workflow', workflowId: 'report', inputData: { region: 'us' } };

    await schedules.updateSchedule(schedule.id, { target });
    expect((await schedules.getSchedule(schedule.id))?.target).toEqual(target);

    // An edit of another field keeps it.
    await schedules.updateSchedule(schedule.id, { cron: '0 10 * * *', target: undefined });
    expect(await schedules.getSchedule(schedule.id)).toMatchObject({ target, cron: '0 10 * * *' });

    await schedules.deleteSchedule(schedule.id);
  });
});
