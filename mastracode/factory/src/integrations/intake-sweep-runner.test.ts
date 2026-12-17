import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import { intakeRunGuard } from '../routes/intake-run-guard.js';
import { IntegrationStorage } from '../storage/domains/integrations/base.js';
import { cadence, IntakeRunner } from './intake-sweep-runner.js';

async function host(interval = 300000, schedules = true, failDiscovery = false) {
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
      discover: async batch => {
        if (failDiscovery) throw new Error('offline');
        return batch.due.map(operation => ({ operation, key: 'private' }));
      },
      execute: async ({ operation }, check) => {
        await check();
        calls.push(operation);
      },
    },
    'test:issue-reconcile',
  );
  const mastra = new Mastra({
    logger: false,
    storage: schedules
      ? db.getMastraStorage()
      : new MastraCompositeStore({
          id: 'without-schedules',
          default: db.getMastraStorage(),
          domains: { schedules: false },
        }),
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
    for (const [route, payload] of [
      ['schedules', { workflowId: 'factory-intake-test', event: {} }],
      ['workflows/events', { id: null, event: { data: { workflowId: 'factory-intake-test' } } }],
    ] as const) {
      const response = await app.request(`/api/${route}`, { method: 'POST', body: JSON.stringify(payload) });
      expect(response.status).toBe(404);
    }
    expect((await app.request('/api/workflows/other/start', { method: 'POST' })).status).toBe(200);
  }
});

it('starts the same persisted workflow without schedules and drains queued imports once', async () => {
  const { mastra, runner, calls } = await host(300000, false);
  const attempts: string[] = [];
  runner.backlog = async ({ operation, key }) => {
    attempts.push(operation + key);
    if (operation === 'backlog-issues') throw new Error('upstream');
  };
  await runner.request(['one', 'one']);
  await mastra.startWorkers();
  await vi.waitFor(
    async () => expect((await runner.workflow.listWorkflowRuns({ status: 'failed' })).runs).toHaveLength(1),
    { timeout: 5000 },
  );
  expect(attempts).toEqual(['backlog-issuesone', 'backlog-issuesone', 'backlog-issuesone', 'backlog-pullsone']);
  await runner.request();
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(attempts).toHaveLength(4);
});

it('bounds terminal history without deleting a suspended run or another workflow', async () => {
  const { mastra, runner } = await host();
  await mastra.startWorkers();
  const store = (await mastra.getStorage()!.getStore('workflows'))!;
  const workflowName = runner.workflow.id;
  const sample = await vi.waitFor(async () => {
    const { runs } = await store.listWorkflowRuns({ workflowName, status: 'success' });
    expect(runs).toHaveLength(1);
    return runs[0]!;
  });
  const snapshot = await store.loadWorkflowSnapshot({ workflowName, runId: sample.runId });
  if (!snapshot) throw new Error('missing snapshot');
  const persist = (runId: string, status: typeof snapshot.status, name = workflowName) =>
    store.persistWorkflowSnapshot({ workflowName: name, runId, snapshot: { ...snapshot, runId, status } });
  await persist('held', 'suspended');
  await persist('board', 'failed', 'factory-board');
  for (let i = 0; i < 330; i++) await persist(`run-${i}`, i % 2 ? 'failed' : 'success');
  await runner.prune();
  const { runs, total } = await store.listWorkflowRuns({ workflowName });
  expect(total).toBe(289);
  expect(runs.map(r => r.runId)).toEqual(expect.arrayContaining(['held', 'run-329']));
  expect(await store.loadWorkflowSnapshot({ workflowName: 'factory-board', runId: 'board' })).toBeTruthy();
  expect(await store.loadWorkflowSnapshot({ workflowName, runId: sample.runId })).toBeFalsy();
}, 15000);

it('drains known and later imports even when periodic discovery stays broken', async () => {
  const { mastra, runner, calls } = await host(300000, false, true);
  runner.backlog = async ({ key, operation }) => {
    calls.push(key + operation);
  };
  await runner.request(['first']);
  await mastra.startWorkers();
  await vi.waitFor(
    async () => expect((await runner.workflow.listWorkflowRuns({ status: 'failed' })).runs).toHaveLength(1),
    { timeout: 5000 },
  );
  await runner.request(['later']);
  await vi.waitFor(() =>
    expect(calls).toEqual(['firstbacklog-issues', 'firstbacklog-pulls', 'laterbacklog-issues', 'laterbacklog-pulls']),
  );
});
