import { randomUUID } from 'node:crypto';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { OracleStore } from '../../index';

const workflowName = 'tool-args-order';
// Oracle keeps the order of small objects and changes it in larger ones.
const args = {
  zip: '75001',
  options: { units: 'c', days: [{ to: 2, from: 1 }] },
  city: 'Paris',
  ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field_${(i * 17) % 40}`, i])),
};
const step = (id: string) =>
  ({
    status: 'success',
    payload: {},
    output: [{ toolCallId: id, toolName: 'weather', args }],
    startedAt: 1,
    endedAt: 2,
  }) as any;

describe.runIf(process.env.RUN_ORACLE_STORAGE_INTEGRATION === 'true')(
  'tool call arguments in saved workflow runs',
  () => {
    let store: OracleStore;
    let workflows: WorkflowsStorage;

    beforeAll(async () => {
      store = new OracleStore({
        id: 'tool-args-order',
        user: process.env.ORACLE_DATABASE_USER ?? 'mastra_test',
        password: process.env.ORACLE_DATABASE_PASSWORD ?? 'mastra_test_password',
        connectString: process.env.ORACLE_DATABASE_CONNECT_STRING ?? 'localhost:1521/FREEPDB1',
        skipDefaultIndexes: true,
      });
      await store.init();
      workflows = (await store.getStore('workflows'))!;
    });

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
  },
);
