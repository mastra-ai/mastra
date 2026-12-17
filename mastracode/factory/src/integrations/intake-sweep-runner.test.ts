import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { intakeRunGuard } from '../routes/intake-run-guard.js';
import { IntegrationStorage } from '../storage/domains/integrations/base.js';
import { cadence, IntakeRunner } from './intake-sweep-runner.js';

async function host(interval = 300000) {
  const db = new LibSQLFactoryStorage({ id: 'intake', url: ':memory:' });
  const storage = db.registerDomain(new IntegrationStorage());
  await db.init();
  const calls: string[] = [];
  const runner = new IntakeRunner(
    'test-issue-reconcile',
    'test',
    storage,
    {
      intervals: { issues: interval },
      discover: async batch => batch.due.map(operation => ({ operation, key: 'private' })),
      execute: async ({ operation }, check) => {
        await check();
        calls.push(operation);
      },
    },
    'test:issue-reconcile',
  );
  const mastra = new Mastra({
    logger: false,
    storage: db.getMastraStorage(),
    workers: [runner],
    workflows: { [runner.workflow.id]: runner.workflow },
  });
  onTestFinished(async () => {
    await mastra.shutdown();
    await db.close();
  });
  return { mastra, runner, calls };
}

it('fires through the persisted schedule and honors queued work without repeating boot', async () => {
  const { mastra, runner, calls } = await host();
  await mastra.startWorkers();
  await vi.waitFor(() => expect(calls).toEqual(['issues']));
  const id = `schedule_${runner.workflow.id}`;
  expect(await mastra.schedules.get(id)).toMatchObject({ cron: '*/5 * * * *' });
  await runner.sweep.request();
  await mastra.schedules.run(id);
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  await runner.stop();
  await runner.start();
  await runner.stop();
  expect(calls).toHaveLength(2);
});

it('does not round mixed clocks or leave timers running after shutdown', async () => {
  expect(cadence([90000, 300000])).toEqual({ interval: 90000 });
  const { mastra, runner, calls } = await host(70);
  await mastra.startWorkers();
  await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1));
  await runner.stop();
  const stopped = calls.length;
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(calls).toHaveLength(stopped);
  expect(await mastra.schedules.list({ workflowId: runner.workflow.id })).toHaveLength(0);
});

it('keeps global details local and blocks manual execution including indirect scheduling', async () => {
  for (const deployed of [true, false]) {
    const app = new Hono().use('*', intakeRunGuard(deployed)).all('*', c => c.text('ok'));
    const path = '/api/workflows/factory-intake-%74est';
    expect((await app.request(`${path}/runs`)).status).toBe(deployed ? 404 : 200);
    expect((await app.request(`${path}/start`, { method: 'POST' })).status).toBe(404);
    expect(
      (
        await app.request('/api/schedules', {
          method: 'POST',
          body: JSON.stringify({ workflowId: 'factory-intake-test' }),
        })
      ).status,
    ).toBe(404);
    expect((await app.request('/api/workflows/other/start', { method: 'POST' })).status).toBe(200);
  }
});
