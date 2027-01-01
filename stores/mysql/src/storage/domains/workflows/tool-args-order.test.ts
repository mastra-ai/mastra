import { randomUUID } from 'node:crypto';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MySQLStore } from '../../index';

const workflowName = 'tool-args-order';
const config = {
  host: process.env.MYSQL_HOST || 'localhost',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  allowPublicKeyRetrieval: true,
};
// Its own database: the shared storage suite deletes every saved run in the default one.
const database = `run_args_order_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const store = new MySQLStore({ ...config, database, id: 'tool-args-order', max: 3 });
const pool = createPool({ ...config, connectionLimit: 1 });
let workflows: WorkflowsStorage;

const args = (city = 'Paris') => ({ zip: '75001', options: { units: 'c', days: [{ to: 2, from: 1 }] }, city });
const call = (id: string, value: unknown = args()) => ({ toolCallId: id, toolName: 'weather', args: value });
const step = (output: unknown, status = 'success', metadata?: Record<string, unknown>) =>
  ({ status, payload: {}, output, startedAt: 1, endedAt: 2, ...(metadata && { metadata }) }) as any;
const header = (runId: string) =>
  ({
    runId,
    status: 'running',
    serializedStepGraph: [],
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    waitingPaths: {},
    timestamp: 1,
  }) as any;
const snapshot = (runId: string, context: Record<string, unknown>) => ({ ...header(runId), value: {}, context }) as any;
const text = (value: unknown) => JSON.stringify(value);

beforeAll(async () => {
  await pool.query(`CREATE DATABASE \`${database}\``);
  await store.init();
  workflows = (await store.getStore('workflows'))!;
});
afterAll(async () => {
  await store.close?.();
  await pool.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await pool.end();
});

describe('tool call arguments in saved workflow runs', () => {
  it('keeps their key order in a snapshot through every read and rewrite', async () => {
    const runId = randomUUID();
    const calls = [call('a'), call('b', { b: 1, a: 2 })];
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, { llm: step(calls) }) });

    const loaded = async () => (await workflows.loadWorkflowSnapshot({ workflowName, runId }))!.context as any;
    expect(text((await loaded()).llm.output.map((c: any) => c.args))).toBe(text(calls.map(c => c.args)));
    // Exactly what was saved: nothing of the adapter's own is left in it.
    expect((await loaded()).llm.output).toStrictEqual(calls);

    const merged = await workflows.updateWorkflowResults({
      workflowName,
      runId,
      stepId: 'next',
      result: step([call('c')]),
      requestContext: {},
    });
    expect(text((merged as any).llm.output[0].args)).toBe(text(args()));
    const updated = await workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'suspended' } });
    expect((updated!.context as any).llm.output).toStrictEqual(calls);

    const byId = (await workflows.getWorkflowRunById({ workflowName, runId }))!.snapshot as any;
    const listed = (await workflows.listWorkflowRuns({ workflowName })).runs.find(r => r.runId === runId)!
      .snapshot as any;
    for (const context of [await loaded(), byId.context, listed.context]) {
      expect(text(context.llm.output[0].args)).toBe(text(args()));
      expect(text(context.next.output[0].args)).toBe(text(args()));
    }
  });

  it('loads rows saved without the key order, and rows another version edited since', async () => {
    const edit = (sql: string, params: unknown[]) =>
      pool.query(`UPDATE ${database}.mastra_workflow_snapshot SET snapshot = ${sql} WHERE run_id = ?`, params);
    const save = async (calls: unknown[]) => {
      const runId = randomUUID();
      await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, { llm: step(calls) }) });
      return runId;
    };
    const load = async (runId: string) =>
      ((await workflows.loadWorkflowSnapshot({ workflowName, runId }))!.context as any).llm.output;

    const old = await save([call('a')]);
    await edit(`JSON_REMOVE(snapshot, '$.context.llm.output[0].__argsKeys')`, [old]);
    expect(await load(old)).toStrictEqual([call('a')]);

    // The arguments changed and the saved key names did not.
    const edited = await save([call('a')]);
    const now = { options: 'none', extra: { y: 1 }, zip: ['75001'] };
    await edit(`JSON_SET(snapshot, '$.context.llm.output[0].args', CAST(? AS JSON))`, [JSON.stringify(now), edited]);
    expect(await load(edited)).toStrictEqual([call('a', now)]);
    for (const broken of ['{"keys": []}', '{"keys": null}', '{"keys": [1, null, [["zip"]], {"a": 1}]}']) {
      await edit(`JSON_SET(snapshot, '$.context.llm.output[0].__argsKeys', CAST(? AS JSON))`, [broken, edited]);
      expect(await load(edited)).toStrictEqual([call('a', now)]);
    }

    // An earlier version saved a run whose own data has a field of that name.
    for (const own of [5, 'zip', ['x'], { a: 1 }]) {
      await edit(`JSON_SET(snapshot, '$.context.llm.output[0].__argsKeys', CAST(? AS JSON))`, [
        JSON.stringify(own),
        edited,
      ]);
      expect(await load(edited)).toStrictEqual([{ ...call('a', now), __argsKeys: own }]);
    }
  });
});
