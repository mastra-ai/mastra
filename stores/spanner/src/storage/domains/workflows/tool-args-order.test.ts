import { randomUUID } from 'node:crypto';
import { Spanner } from '@google-cloud/spanner';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SpannerStore } from '../../index';

const projectId = process.env.SPANNER_PROJECT_ID || 'test-project';
const instanceId = process.env.SPANNER_INSTANCE_ID || 'test-instance';
const EMULATOR_HOST = process.env.SPANNER_EMULATOR_HOST || 'localhost:9010';
const databaseId = `db-args-${Date.now() % 10_000_000}`;
const spannerOptions = {
  servicePath: EMULATOR_HOST.split(':')[0],
  port: Number(EMULATOR_HOST.split(':')[1] ?? 9010),
  sslCreds: undefined,
};

const workflowName = 'tool-args-order';
const args = { zip: '75001', options: { units: 'c', days: [{ to: 2, from: 1 }] }, city: 'Paris' };
const step = (id: string) =>
  ({
    status: 'success',
    payload: {},
    output: [{ toolCallId: id, toolName: 'weather', args }],
    startedAt: 1,
    endedAt: 2,
  }) as any;

describe.runIf(process.env.ENABLE_TESTS === 'true')('tool call arguments in saved workflow runs', () => {
  let store: SpannerStore;
  let workflows: WorkflowsStorage;

  beforeAll(async () => {
    process.env.SPANNER_EMULATOR_HOST = EMULATOR_HOST;
    const client = new Spanner({ projectId, ...spannerOptions });
    const instance = client.instance(instanceId);
    const [exists] = await instance.exists();
    if (!exists) {
      const [, created] = await client.createInstance(instanceId, {
        config: 'emulator-config',
        nodes: 1,
        displayName: instanceId,
      });
      await (created as any).promise();
    }
    const [, created] = await instance.createDatabase(databaseId);
    await (created as any).promise();
    client.close();

    store = new SpannerStore({ id: 'tool-args-order', projectId, instanceId, databaseId, spannerOptions });
    await store.init();
    workflows = (await store.getStore('workflows'))!;
  }, 120_000);

  afterAll(() => store?.close?.());

  it('keeps their key order through every read and rewrite', async () => {
    const runId = randomUUID();
    const expectOrder = (context: any, ...steps: string[]) => {
      for (const id of steps) {
        // Exactly what was saved: nothing of the adapter's own is left in it.
        expect(context[id].output).toStrictEqual(step(id).output);
        expect(JSON.stringify(context[id].output[0].args)).toBe(JSON.stringify(args));
      }
    };
    const loaded = async () => (await workflows.loadWorkflowSnapshot({ workflowName, runId }))!.context;

    await workflows.persistWorkflowSnapshot({
      workflowName,
      runId,
      snapshot: {
        runId,
        status: 'running',
        value: {},
        context: { first: step('first') },
        serializedStepGraph: [],
        activePaths: [],
        activeStepsPath: {},
        suspendedPaths: {},
        resumeLabels: {},
        waitingPaths: {},
        timestamp: 1,
      } as any,
    });
    expectOrder(await loaded(), 'first');

    const merged = await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'second',
      result: step('second'),
      requestContext: {},
      state: step('__state'),
    });
    expectOrder(merged, 'first', 'second', '__state');
    expectOrder(await loaded(), 'first', 'second', '__state');

    const updated = await workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'suspended' } });
    expectOrder(updated!.context, 'first', 'second', '__state');
    expectOrder(await loaded(), 'first', 'second', '__state');

    const one = await workflows.getWorkflowRunById({ workflowName, runId });
    expectOrder((one!.snapshot as any).context, 'first', 'second', '__state');
    const { runs } = await workflows.listWorkflowRuns({ workflowName });
    expectOrder((runs.find(run => run.runId === runId)!.snapshot as any).context, 'first', 'second', '__state');
  });
});
