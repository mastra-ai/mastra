import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { expect, it, onTestFinished } from 'vitest';
import { IntegrationStorage } from '../storage/domains/integrations/base.js';
import { IntakeLeaseLost, IntakeSweep, intakeWorkflow } from './intake-sweep-workflow.js';
import type { IntakeSource } from './intake-sweep-workflow.js';

async function pair(source: IntakeSource) {
  const dir = mkdtempSync(join(tmpdir(), 'sweeps-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  let now = 100;
  async function replica(id: string) {
    const db = new LibSQLFactoryStorage({ id, url: `file:${dir}/shared.db` });
    const storage = db.registerDomain(new IntegrationStorage());
    await db.init();
    onTestFinished(() => db.close());
    const sweep = new IntakeSweep('test', storage, source, () => now);
    const workflow = intakeWorkflow(
      sweep,
      () => true,
      async () => {},
    );
    const mastra = new Mastra({
      logger: false,
      storage: db.getMastraStorage(),
      workflows: { [workflow.id]: workflow },
    });
    return {
      sweep,
      mastra,
      workflow,
      async start() {
        const run = await workflow.createRun();
        return { id: run.runId, result: await run.start({ inputData: {} }) };
      },
    };
  }
  return {
    a: await replica('a'),
    b: await replica('b'),
    advance: () => {
      now += 61000;
    },
  };
}

it('rejects canceled writes and allows takeover after the last renewal expires', async () => {
  const { a, b, advance } = await pair({
    intervals: { issues: 60000 },
    discover: async () => [],
    execute: async () => {},
  });
  const controller = new AbortController();
  await a.sweep.claim('canceled');
  await expect(
    a.sweep.owned(
      'canceled',
      controller.signal,
      async (_, check) => {
        controller.abort();
        await check();
      },
      () => {},
    ),
  ).rejects.toThrow('ownership');
  expect(await b.sweep.claim('successor')).toBeUndefined();
  advance();
  expect(await b.sweep.claim('successor')).toMatchObject({ run: 'successor', due: ['issues'] });
});

it('arbitrates 20 simultaneous due claims across independent database clients', async () => {
  const { a, b, advance } = await pair({
    intervals: { issues: 60000 },
    discover: async () => [],
    execute: async () => {},
  });
  for (let i = 0; i < 20; i++) {
    const claims = await Promise.all([a.sweep.claim(`a${i}`), b.sweep.claim(`b${i}`)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    advance();
  }
});

it('persists sanitized attempts and healthy siblings before failing the aggregate', async () => {
  const calls: string[] = [];
  const { a, b } = await pair({
    intervals: { issues: 60000 },
    discover: async () => ['bad', 'flaky', 'healthy'].map(key => ({ key: `private-${key}`, operation: 'issues' })),
    execute: async ({ key }) => {
      calls.push(key);
      if (key === 'private-bad' || (key === 'private-flaky' && calls.length === 4)) throw new Error('secret');
    },
  });
  const { result, id } = await a.start();
  expect(calls).toEqual([
    'private-bad',
    'private-bad',
    'private-bad',
    'private-flaky',
    'private-flaky',
    'private-healthy',
  ]);
  expect(result.status).toBe('failed');
  const stored = await b.workflow.getWorkflowRunById(id);
  expect(stored?.status).toBe('failed');
  expect(JSON.stringify(stored)).not.toMatch(/secret|private-/);
  expect(stored?.steps?.reconcile).toMatchObject({
    output: [
      { attempts: 3, status: 'failed' },
      { attempts: 2, status: 'success' },
      { attempts: 1, status: 'success' },
    ],
  });
  expect((await b.start()).result.status).toBe('success');
  expect(calls).toHaveLength(6);
});

it('fences expired writes and completion, resumes after a checkpoint and keeps late requests', async () => {
  const calls: string[] = [];
  const { a, b, advance } = await pair({
    intervals: { issues: 60000 },
    discover: async () => [],
    execute: async ({ key }) => {
      calls.push(key);
    },
  });
  const signal = new AbortController().signal;
  await a.sweep.claim('old');
  await a.sweep.owned(
    'old',
    signal,
    async () => {},
    batch => {
      batch.targets = ['first', 'second'].map(key => ({ operation: 'issues', key }));
      batch.results = [{ index: 0, operation: 'issues', status: 'success', attempts: 1 }];
    },
  );
  await expect(
    a.sweep.owned(
      'old',
      signal,
      async (_, check) => {
        await b.sweep.request();
        advance();
        expect((await b.start()).result.status).toBe('success');
        await check();
        calls.push('stale');
      },
      () => {},
    ),
  ).rejects.toThrow('ownership');
  expect(calls).toEqual(['second']);
  await expect(a.sweep.finish('old')).rejects.toThrow('ownership');
  expect(await b.sweep.pending()).toBe(true);
});

it('defers a contested import without exhausting its attempts or repeating completed work', async () => {
  const calls: string[] = [];
  let blocked = true;
  const { a, b, advance } = await pair({
    intervals: {},
    discover: async batch => batch.backlog.map(key => ({ key, operation: 'backlog-issues' })),
    execute: async ({ key }) => {
      calls.push(key);
      if (key === 'second' && blocked) throw new IntakeLeaseLost('busy');
    },
  });
  await a.sweep.request(['first', 'second']);
  expect((await a.start()).result.status).toBe('failed');
  expect(calls).toEqual(['first', 'second']);
  blocked = false;
  advance();
  expect(await b.sweep.pending()).toBe(true);
  expect((await b.start()).result.status).toBe('success');
  expect(calls).toEqual(['first', 'second', 'second']);
});
