import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { Hono } from 'hono';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as metrics from '../metrics/intake.js';
import { intakeRunGuard } from '../routes/intake-run-guard.js';
import { createPlaintextFactorySecretEncryption } from '../secret-encryption.js';
import { IntakeStorage } from '../storage/domains/intake/base.js';
import { IntakeDeliveries } from '../storage/domains/intake/deliveries.js';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import type { IntakeEvent } from './intake-event.js';
import { createIntakeWorkflow, IntakeWorker } from './intake-workflow.js';

const opened: IntakeEvent = {
  integrationId: 'github',
  installationId: '7',
  sourceId: '91',
  kind: 'issue',
  externalId: '42',
  deliveryId: 'new',
  revision: '2026-03-01T10:00:00Z',
  targets: [{ orgId: 'private-org', projectId: 'project', linkId: 'link', connectionId: 'connection' }],
  item: { title: 'private-title', state: 'open' },
  change: { action: 'reopened', actor: { login: 'private-user' }, titleChanged: false, bodyChanged: false },
};

async function pair() {
  const dbs = await createSharedFactoryDatabaseForTests();
  const clients = [dbs.open('a'), dbs.open('b')] as const;
  for (const db of clients) {
    db.registerDomain(new IntakeStorage());
    await db.init();
  }
  const [a, b] = clients.map(db => new IntakeDeliveries(db, createPlaintextFactorySecretEncryption()));
  return { a, b, db: clients[1], storage: clients[1].getMastraStorage() };
}

it('arbitrates launch across replicas, preserving the next delivery and independent work after launcher death', async () => {
  const { a, b } = await pair();
  const id = await a.accept(opened);
  expect(await b.accept(opened)).toBe(id);
  const next = await a.accept({ ...opened, deliveryId: 'later' });
  const other = await b.accept({ ...opened, externalId: '43' });
  const claimed = (await Promise.all([a.claim(10), b.claim(10)])).flat();
  expect(claimed.sort()).toEqual([id, other].sort());
  expect(await b.resolve(next)).toBeUndefined();
  expect(await b.claim(10, Date.now() + 61_000)).toContain(id);
  await b.finish(id, Date.parse(opened.revision!));
  expect(await a.claim(10)).toEqual([next]);
  expect(await a.resolve(id)).toBeUndefined();
});

it('retries within Mastra, keeps private data out of snapshots and rejects stale closure after reopening', async () => {
  const { a, b, storage } = await pair();
  let attempts = 0;
  const workflow = createIntakeWorkflow(b, async event => {
    if (++attempts === 1) throw Error('private-error');
    return { status: 'committed', revision: Date.parse(event.revision!) };
  });
  const mastra = new Mastra({ storage, workflows: { [workflow.id]: workflow }, logger: false });
  onTestFinished(async () => {
    await mastra.stopWorkers();
  });
  const id = await a.accept(opened);
  const stale = await a.accept({
    ...opened,
    deliveryId: 'old',
    change: { ...opened.change!, action: 'closed' },
    item: { state: 'closed' },
    revision: '2026-02-01T10:00:00Z',
  });
  const edit = await a.accept({
    ...opened,
    deliveryId: 'edit',
    change: { ...opened.change!, action: 'edited', titleChanged: true },
    revision: '2026-02-01T10:00:00Z',
  });
  for (const [runId, result] of [
    [id, 'committed'],
    [stale, 'stale'],
    [edit, 'stale'],
  ] as const) {
    await b.prune(Date.now() + 8 * 86400_000);
    const run = await workflow.createRun({ runId });
    expect(await run.start({ inputData: { id: runId } })).toMatchObject({ status: 'success', result });
    const snapshot = await (
      await storage.getStore('workflows')
    )?.getWorkflowRunById({ workflowName: workflow.id, runId });
    expect(snapshot).toBeTruthy();
    expect(JSON.stringify(snapshot)).not.toContain('private-');
  }
  expect(attempts).toBe(2);
});

it('isolates identical provider identities in separate tenants and rejects oversized observations before acceptance', async () => {
  const { a, b } = await pair();
  await expect(a.accept({ ...opened, item: { title: 'a'.repeat(300000) } })).rejects.toThrow();
  const first = await a.accept(opened);
  const second = await b.accept({ ...opened, targets: [{ ...opened.targets[0], orgId: 'other' }] });
  expect((await a.claim(8)).sort()).toEqual([first, second].sort());
});

it('resumes pending launches, consumes committed receipts once and prunes only excess terminal runs', async () => {
  const { a, b, storage } = await pair();
  let calls = 0;
  const workflow = createIntakeWorkflow(b, async () => {
    calls++;
    return { status: 'committed', revision: 10 };
  });
  const worker = new IntakeWorker(b, workflow);
  const mastra = new Mastra({ storage, workflows: { [workflow.id]: workflow }, logger: false });
  onTestFinished(async () => {
    await mastra.stopWorkers();
  });
  await worker.init({ mastra, storage, logger: mastra.getLogger(), pubsub: new EventEmitterPubSub() });
  const runId = await a.accept(opened);
  await workflow.createRun({ runId });
  await worker.drain();
  expect(calls).toBe(1);
  expect(await a.accept(opened)).toBe(runId);
  await worker.drain();
  expect(calls).toBe(1);
  const store = await storage.getStore('workflows');
  if (!store) throw Error('Missing workflow storage');
  const workflowName = workflow.id;
  const snapshot = await store.loadWorkflowSnapshot({ workflowName, runId });
  if (!snapshot) throw Error('No snapshot');
  expect(snapshot.status).toBe('success');
  for (let i = 0; i < 295; i++)
    await store.persistWorkflowSnapshot({
      workflowName,
      runId: `history-${i}`,
      snapshot,
      createdAt: new Date(1000 + i),
    });
  await store.persistWorkflowSnapshot({
    workflowName,
    runId: 'held',
    snapshot: { ...snapshot, status: 'suspended' },
    createdAt: new Date(10),
  });
  await store.persistWorkflowSnapshot({ workflowName: 'factory-board', runId: 'other', snapshot });
  await worker.prune();
  expect((await store.listWorkflowRuns({ workflowName, page: 0, perPage: 1 })).total).toBe(289);
  expect(await store.loadWorkflowSnapshot({ workflowName, runId: 'history-0' })).toBeNull();
  expect(await store.loadWorkflowSnapshot({ workflowName, runId: 'held' })).toBeTruthy();
  expect(await store.loadWorkflowSnapshot({ workflowName: 'factory-board', runId: 'other' })).toBeTruthy();
});

it('redrives exhausted native retries only after a guarded delete and refuses unguarded storage', async () => {
  const { a, b, storage } = await pair();
  let attempts = 0;
  const workflow = createIntakeWorkflow(b, async () => {
    if (++attempts <= 3) throw Error('offline');
    return { status: 'committed', revision: 10 };
  });
  const worker = new IntakeWorker(b, workflow);
  const mastra = new Mastra({ storage, workflows: { [workflow.id]: workflow }, logger: false });
  onTestFinished(async () => {
    await mastra.stopWorkers();
  });
  await worker.init({ mastra, storage, logger: mastra.getLogger(), pubsub: new EventEmitterPubSub() });
  const store = await storage.getStore('workflows');
  if (!store) throw Error('Missing workflow storage');
  const runId = await a.accept(opened);
  const run = await workflow.createRun({ runId });
  expect((await run.start({ inputData: { id: runId } })).status).toBe('failed');
  expect(attempts).toBe(3);
  const guard = vi.spyOn(store, 'supportsGuardedRunDeletes').mockReturnValue(false);
  try {
    await expect(worker.drain()).rejects.toThrow('guarded');
    await expect(worker.prune()).rejects.toThrow('guarded');
  } finally {
    guard.mockRestore();
  }
  expect(await a.resolve(runId)).toBeTruthy();
  await worker.drain();
  expect(attempts).toBe(4);
  expect(await a.resolve(runId)).toBeUndefined();
  expect((await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId }))?.status).toBe('success');
});

it('blocks hosted reads and direct, event and schedule starts while retaining local inspection', async () => {
  for (const hosted of [true, false]) {
    const app = new Hono();
    app.use('*', intakeRunGuard(hosted));
    app.all('*', c => c.text('allowed'));
    const workflowId = 'factory-intake';
    const path = '/api/workflows/factory%2Dintake';
    expect((await app.request(path + '/runs')).status).toBe(hosted ? 404 : 200);
    for (const [url, body] of [
      [path + '/start', {}],
      [path + '/runs/r/restart', {}],
      ['/api/schedules', { workflowId }],
      ['/api/workflows/events', { event: { data: { workflowId } } }],
    ] as const)
      expect((await app.request(url, { method: 'POST', body: JSON.stringify(body) })).status).toBe(404);
    expect((await app.request('/api/workflows/other/start', { method: 'POST' })).status).toBe(200);
  }
});

it('counts only committed discovery replays, once after a retry', async () => {
  const { a, storage } = await pair();
  const count = vi.spyOn(metrics, 'recordIntakeReplay');
  let attempts = 0;
  const workflow = createIntakeWorkflow(a, async event => {
    if (++attempts === 1) throw Error('offline');
    return { status: event.deliveryId === 'duplicate' ? 'replayed' : 'committed', revision: null };
  });
  const host = new Mastra({ storage, workflows: { [workflow.id]: workflow }, logger: false });
  onTestFinished(async () => {
    count.mockRestore();
    await host.stopWorkers();
  });
  for (const deliveryId of ['repair', 'duplicate', 'ordinary']) {
    const id = await a.accept({
      ...opened,
      deliveryId,
      change: undefined,
      reconciliation: deliveryId === 'ordinary' ? undefined : 'issues',
    });
    const run = await workflow.createRun({ runId: id });
    expect((await run.start({ inputData: { id } })).status).toBe('success');
  }
  expect(attempts).toBe(4);
  expect(count).toHaveBeenCalledExactlyOnceWith('github', 'issues');
});

it('quarantines a failed delivery, advances its queue and permits a later redelivery', async () => {
  const { a, b, db, storage } = await pair();
  const id = await a.accept(opened);
  const next = await a.accept({ ...opened, deliveryId: 'next' });
  let attempts = 0;
  const workflow = createIntakeWorkflow(b, async event => {
    if (event.deliveryId === 'new') {
      attempts++;
      throw Error('private');
    }
    return { status: 'committed', revision: 42 };
  });
  const worker = new IntakeWorker(b, workflow);
  const mastra = new Mastra({ storage, workflows: { [workflow.id]: workflow }, logger: false });
  onTestFinished(async () => {
    await mastra.stopWorkers();
  });
  await worker.init({ mastra, storage, logger: mastra.getLogger(), pubsub: new EventEmitterPubSub() });
  for (let i = 0; i < 4; i++) {
    await db.ops.updateMany('factory_intake_deliveries', { id }, { available: 0 });
    await worker.drain();
  }
  expect(attempts).toBe(9);
  expect(await a.resolve(next)).toBeTruthy();
  await worker.drain();
  expect(await a.resolve(next)).toBeUndefined();
  const replay = await a.accept(opened);
  expect(replay).not.toBe(id);
  expect((await b.resolve(replay))?.previousRevision).toBe(42);
});
