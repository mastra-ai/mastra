import { randomUUID } from 'node:crypto';
import { getErrorFromUnknown } from '@mastra/core/error';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoDBStore } from '../../index';
import type { WorkflowsStorageMongoDB } from './index';

const uri = process.env.MONGODB_URL || 'mongodb://localhost:27017';
const dbName = `snapshot_writes_${randomUUID().replaceAll('-', '')}`;

describe('MongoDB workflow snapshot writes', () => {
  const store = new MongoDBStore({ id: 'snapshot-writes', uri, dbName });
  let workflows: WorkflowsStorageMongoDB;
  const workflowName = 'orders';

  beforeAll(async () => {
    await store.init();
    workflows = (await store.getStore('workflows')) as WorkflowsStorageMongoDB;
  });
  afterAll(async () => {
    const client = new MongoClient(uri);
    try {
      await client.db(dbName).dropDatabase();
    } finally {
      await Promise.all([client.close(), store.close()]);
    }
  });

  const seed = async (snapshot: Partial<WorkflowRunState> = {}, resourceId?: string) => {
    const runId = randomUUID();
    const stored = { runId, status: 'running', context: {}, value: {}, ...snapshot } as WorkflowRunState;
    await workflows.persistWorkflowSnapshot({ workflowName, runId, resourceId, snapshot: stored });
    return { runId, stored };
  };
  const load = (runId: string) => workflows.loadWorkflowSnapshot({ workflowName, runId });

  // An update pipeline reads a string starting with `$` as a field path and rejects such keys.
  const values = { price: '$5.00', path: '$status', whole: '$$ROOT', 'user.name': 'ada', $ref: 'a', list: ['$status'] };

  it('keeps step results, state and request context that look like MongoDB expressions', async () => {
    const { runId } = await seed();
    const result = { status: 'success' as const, payload: values, output: values, startedAt: 1, endedAt: 2 };

    const context = await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'price.lookup',
      result,
      requestContext: values,
      state: values,
    });

    expect(context).toEqual({ 'price.lookup': result, __state: values });
    expect(await load(runId)).toMatchObject({ context, requestContext: values });
  });

  it('keeps every item of a foreach whose results look like MongoDB expressions', async () => {
    const { runId } = await seed();
    const items = Array.from({ length: 8 }, (_, i) => ({ ...values, price: `$${i}.00` }));
    const write = (index: number) =>
      workflows.updateWorkflowResults({
        workflowName,
        runId,
        stepId: 'price.lookup',
        result: { status: 'running', payload: values, output: items.map((v, i) => (i === index ? v : null)) } as any,
        requestContext: values,
      });

    await Promise.all(items.map((_, index) => write(index)));

    const stored = await load(runId);
    expect((stored?.context['price.lookup'] as any).output).toEqual(items);
    expect(stored?.requestContext).toEqual(values);
  });

  it('keeps a run state update that looks like a MongoDB expression', async () => {
    const { runId } = await seed();
    const result = { status: 'success' as const, output: values };

    await workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'success', result } as any });

    expect(await load(runId)).toMatchObject({ status: 'success', result });
  });

  it('keeps why a step and its run failed', async () => {
    const error = getErrorFromUnknown(new Error('card declined'));
    const failed = { status: 'failed' as const, error, payload: {}, startedAt: 1, endedAt: 2 };
    const { runId } = await seed({ context: { validate: failed } as any });

    await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'charge',
      result: failed,
      requestContext: {},
    });
    await workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'failed', error } });

    const message = { error: { message: 'card declined' } };
    expect(await load(runId)).toMatchObject({ ...message, context: { validate: message, charge: message } });
  });

  it('keeps the resource of a run saved again without one', async () => {
    const { runId, stored } = await seed({}, 'resource-1');
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: stored });
    expect((await workflows.getWorkflowRunById({ workflowName, runId }))?.resourceId).toBe('resource-1');
  });

  it('refuses a write that has not seen the last resume event', async () => {
    const { runId, stored } = await seed();
    const write = (expectedLastTriggerEventId: string | null, applied: string[]) =>
      workflows.persistWorkflowSnapshot({
        workflowName,
        runId,
        snapshot: { ...stored, appliedTriggerEventIds: applied },
        expectedLastTriggerEventId,
        requireStoredRun: true,
      });

    expect(await write(null, ['$first'])).toBe(true);
    expect(await write(null, ['late'])).toBe(false);
    expect(await write('$first', ['$first', 'second'])).toBe(true);
    expect(await write('$first', ['late'])).toBe(false);
    expect((await load(runId))?.appliedTriggerEventIds).toEqual(['$first', 'second']);
  });

  it('stores a first write when another server creates and deletes the run meanwhile', async () => {
    const client = new MongoClient(uri);
    const runId = randomUUID();
    const snapshot = { runId, status: 'running', context: {}, value: {} } as unknown as WorkflowRunState;
    let updates = 0;
    const getCollection = async (name: string) =>
      new Proxy(client.db(dbName).collection(name), {
        get(collection, key) {
          const value = Reflect.get(collection, key, collection);
          if (key !== 'updateOne') return typeof value === 'function' ? value.bind(collection) : value;
          return async (...args: unknown[]) => {
            updates++;
            if (updates === 2) await workflows.deleteWorkflowRunById({ workflowName, runId });
            const result = await value.apply(collection, args);
            if (updates === 1) await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot });
            return result;
          };
        },
      });
    const connectorHandler = { getCollection, close: () => client.close() } as any;
    const slow = new MongoDBStore({ id: 'slow-writer', connectorHandler, disableInit: true });
    try {
      const writer = (await slow.getStore('workflows'))!;
      const write = { workflowName, runId, snapshot, expectedStatus: 'running' as const };

      expect(await writer.persistWorkflowSnapshot(write)).toBe(true);
      expect(updates).toBe(2);
      expect(await load(runId)).toMatchObject({ status: 'running' });
    } finally {
      await slow.close();
    }
  });

  it('does not bring back a deleted run when the write requires a stored one', async () => {
    const { runId, stored } = await seed();
    await workflows.deleteWorkflowRunById({ workflowName, runId });

    const written = await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      snapshot: stored,
      expectedLastTriggerEventId: null,
      requireStoredRun: true,
    });

    expect(written).toBe(false);
    expect(await load(runId)).toBeNull();
  });

  it('deletes a run only while it matches the guards', async () => {
    const { runId } = await seed({ guardedOnlySnapshotId: 'guard-1' });
    const remove = (guards: { expectedStatus?: 'running' | 'success'; expectedGuardedOnlySnapshotId?: string }) =>
      workflows.deleteWorkflowRunById({ workflowName, runId, ...guards });

    await remove({ expectedStatus: 'success' });
    await remove({ expectedStatus: 'running', expectedGuardedOnlySnapshotId: 'guard-2' });
    expect(await load(runId)).not.toBeNull();

    await remove({ expectedStatus: 'running', expectedGuardedOnlySnapshotId: 'guard-1' });
    expect(await load(runId)).toBeNull();
  });
});
