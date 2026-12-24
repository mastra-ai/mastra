import { randomUUID } from 'node:crypto';
import type { WorkflowsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresStore } from '../../index';
import { connectionString } from '../../test-utils';

const workflowName = 'tool-args-order';
const schemaName = `args_rows_${randomUUID().slice(0, 8)}`;
const store = new PostgresStore({ id: 'tool-args-order', connectionString, schemaName });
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
  await store.init();
  workflows = (await store.getStore('workflows'))!;
});
afterAll(() => store.close());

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

  it('keeps their key order in run entries through patches and in-place edits', async () => {
    const runId = randomUUID();
    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header: header(runId),
      steps: { llm: step([call('a')], 'success', { startedBy: 'e0' }) },
      state: { calls: [call('s')] },
    });
    await workflows.appendWorkflowRunEntries({
      workflowName,
      runId,
      steps: {},
      stepPatches: { llm: [{ op: 'set', path: ['output', 1], value: call('b') }] },
      statePatch: [{ op: 'set', path: ['calls', 1], value: call('t') }],
    });
    // Edits an argument of a call that was saved in an earlier entry.
    await workflows.appendWorkflowRunEntries({
      workflowName,
      runId,
      steps: {},
      stepPatches: { llm: [{ op: 'set', path: ['output', 0, 'args', 'city'], value: 'Rome' }] },
    });
    const check = async () => {
      const run = (await workflows.loadWorkflowSnapshot({ workflowName, runId, storageVersion: 2 }))! as any;
      expect(text(run.context.llm.output.map((c: any) => c.args))).toBe(text([args('Rome'), args()]));
      expect(run.context.llm.output).toStrictEqual([call('a', args('Rome')), call('b')]);
      expect(text(run.value.calls.map((c: any) => c.args))).toBe(text([args(), args()]));
      const steps = (await workflows.loadWorkflowRunSteps({ workflowName, runId, stepIds: ['llm'] })) as any;
      expect(text(steps.llm.output[0].args)).toBe(text(args('Rome')));
      const state = (await workflows.loadWorkflowRunState({ workflowName, runId })) as any;
      expect(text(state.calls[1].args)).toBe(text(args()));
      return run;
    };
    await check();

    // Rewrites the stored step in place, inside the database.
    await workflows.appendWorkflowRunEntriesContinuing({
      workflowName,
      runId,
      steps: { next: step(undefined, 'running', { startedBy: 'e1' }) },
      startGuard: { eventId: 'e1' },
      continued: { stepId: 'llm', eventId: 'e0' },
      requestContext: { from: 'test' },
    } as any);
    expect((await check()).context.llm.metadata.__continuationStarted).toBe(true);
  });

  it('keeps the key order of arguments that a patch sets without their tool call', async () => {
    const runId = randomUUID();
    const pending = { toolCallId: 'a', toolName: 'weather' };
    const edited = { zip: '1', city: 'Rome', options: { z: 1, a: 2 } };
    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId,
      header: header(runId),
      steps: { llm: step([pending, call('b')], 'success', { startedBy: 'e0' }) },
      state: { calls: [pending] },
    });
    await workflows.appendWorkflowRunEntries({
      workflowName,
      runId,
      steps: {},
      stepPatches: {
        llm: [
          { op: 'set', path: ['output', 0, 'args'], value: args() },
          { op: 'set', path: ['output', 1, 'args'], value: edited },
          { op: 'set', path: ['output', 1, 'args', 'options'], value: { units: 'f', days: [] } },
        ],
      },
      statePatch: [{ op: 'set', path: ['calls', 0, 'args'], value: args() }],
    });

    const run = (await workflows.loadWorkflowSnapshot({ workflowName, runId, storageVersion: 2 }))! as any;
    const expected = [call('a'), call('b', { ...edited, options: { units: 'f', days: [] } })];
    expect(run.context.llm.output).toStrictEqual(expected);
    expect(text(run.context.llm.output.map((c: any) => c.args))).toBe(text(expected.map(c => c.args)));
    expect(run.value.calls).toStrictEqual([call('a')]);
    expect(text(run.value.calls[0].args)).toBe(text(args()));
  });

  it('keeps their key order in state drafts, and in the state of a child run whose parent is deleted', async () => {
    const parent = { workflowName, runId: randomUUID() };
    const [full, patched, plain] = [randomUUID(), randomUUID(), randomUUID()];
    const { lastSeq } = (await workflows.writeWorkflowRunCheckpoint({
      ...parent,
      header: header(parent.runId),
      steps: {},
      state: { calls: [call('a')] },
    }))!;
    const fullDraft = await workflows.appendWorkflowRunStateDraft({ ...parent, state: { calls: [call('d')] } });
    const patchDraft = await workflows.appendWorkflowRunStateDraft({
      ...parent,
      on: { seq: lastSeq },
      ops: [
        { op: 'set', path: ['calls', 0, 'args'], value: args('Rome') },
        { op: 'set', path: ['calls', 1], value: call('p') },
      ],
    });
    const expected = {
      [plain]: [call('a')],
      [full]: [call('d')],
      [patched]: [call('a', args('Rome')), call('p')],
    };
    const bases = {
      [plain]: { seq: lastSeq },
      [full]: { seq: fullDraft.seq, draft: true },
      [patched]: { seq: patchDraft.seq, draft: true },
    };
    for (const [runId, base] of Object.entries(bases)) {
      await workflows.writeWorkflowRunCheckpoint({
        workflowName,
        runId,
        header: header(runId),
        steps: {},
        stateBase: { ...parent, ...base },
      } as any);
    }
    const check = async () => {
      for (const [runId, calls] of Object.entries(expected)) {
        const { calls: loaded } = (await workflows.loadWorkflowRunState({ workflowName, runId })) as any;
        expect(loaded).toStrictEqual(calls);
        expect(text(loaded.map((c: any) => c.args))).toBe(text(calls.map(c => c.args)));
      }
    };
    await check();

    // Copies the parent's state into each run built on it.
    await workflows.deleteWorkflowRunById({ ...parent, storageVersion: 2 } as any);
    await check();
    const { kinds } = await store.db.one(
      `SELECT array_agg(DISTINCT kind) AS kinds FROM "${schemaName}".mastra_workflow_run_entries WHERE run_id = ANY($1)`,
      [[plain, full, patched]],
    );
    expect(kinds).toEqual(['state']);
  });

  it("keeps a run's own data that uses the name of the saved key order", async () => {
    const output = [
      { id: 1, __argsKeys: ['x'] },
      call('a', { zip: 1, __argsKeys: 'user', city: 2 }),
      { ...call('b'), __argsKeys: ['x'] },
    ];
    const runId = randomUUID();
    await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, { llm: step(output) }) });
    // Rewrites the whole snapshot from what it loaded.
    await workflows.updateWorkflowState({ workflowName, runId, opts: { status: 'suspended' } });
    const v1 = (await workflows.loadWorkflowSnapshot({ workflowName, runId }))! as any;
    expect(v1.context.llm.output).toStrictEqual(output);

    const entries = randomUUID();
    await workflows.writeWorkflowRunCheckpoint({
      workflowName,
      runId: entries,
      header: header(entries),
      steps: { llm: step(output) },
      state: { output },
    });
    const v2 = (await workflows.loadWorkflowSnapshot({ workflowName, runId: entries, storageVersion: 2 }))! as any;
    expect(v2.context.llm.output).toStrictEqual(output);
    expect(v2.value.output).toStrictEqual(output);
  });

  describe.each([1, 2] as const)('reading whole runs from storage version %i', storageVersion => {
    const save = async (output: unknown[]) => {
      const runId = randomUUID();
      if (storageVersion === 1) {
        await workflows.persistWorkflowSnapshot({
          workflowName,
          runId,
          snapshot: { ...snapshot(runId, { llm: step(output) }), value: { output } },
        });
      } else {
        await workflows.writeWorkflowRunCheckpoint({
          workflowName,
          runId,
          header: header(runId),
          steps: { llm: step(output) },
          state: { output },
        });
      }
      return runId;
    };
    const reads = {
      getWorkflowRunById: (runId: string) => workflows.getWorkflowRunById({ workflowName, runId }),
      listWorkflowRuns: async (runId: string) =>
        (await workflows.listWorkflowRuns({ workflowName })).runs.find(run => run.runId === runId),
    };
    const names = ['getWorkflowRunById', 'listWorkflowRuns'] as const;

    it.each(names)("%s keeps a tool call's own field that looks like the saved key order", async name => {
      const output = [
        { ...call('a'), __argsKeys: { keys: null } },
        { ...call('b'), __argsKeys: { keys: ['city', 'zip'] } },
        { ...call('c'), __argsKeys: { keys: null, own: 'mine' } },
        call('d', { toolCallId: 'inner', args: { b: 1, a: 2 }, __argsKeys: { keys: ['a', 'b'] } }),
      ];
      const { context, value } = (await reads[name](await save(output)))!.snapshot as any;
      expect(context.llm.output).toStrictEqual(output);
      expect(value.output).toStrictEqual(output);
      expect(text(context.llm.output.map((c: any) => c.args))).toBe(text(output.map(c => c.args)));
    });

    it.each(names)('%s loads runs saved without the key order', async name => {
      const runId = await save([call('a')]);
      const [table, column, path] =
        storageVersion === 1
          ? ['mastra_workflow_snapshot', 'snapshot', '{context,llm,output,0,__argsKeys}']
          : ['mastra_workflow_run_entries', 'payload', '{output,0,__argsKeys}'];
      const { rowCount } = await store.db.query(
        `UPDATE "${schemaName}".${table} SET ${column} = ${column} #- $2::text[]
         WHERE run_id = $1 AND ${column} #> $2::text[] IS NOT NULL`,
        [runId, path],
      );
      expect(rowCount).toBeGreaterThan(0);
      const run = (await reads[name](runId))!.snapshot as any;
      expect(run.context.llm.output).toStrictEqual([call('a')]);
    });
  });

  it('loads rows saved without the key order, and rows another version edited since', async () => {
    const table = `"${schemaName}".mastra_workflow_snapshot`;
    const save = async (calls: unknown[]) => {
      const runId = randomUUID();
      await workflows.persistWorkflowSnapshot({ workflowName, runId, snapshot: snapshot(runId, { llm: step(calls) }) });
      return runId;
    };
    const load = async (runId: string) =>
      ((await workflows.loadWorkflowSnapshot({ workflowName, runId }))!.context as any).llm.output;

    const old = await save([call('a')]);
    await store.db.none(
      `UPDATE ${table} SET snapshot = snapshot #- '{context,llm,output,0,__argsKeys}' WHERE run_id = $1`,
      [old],
    );
    expect(await load(old)).toStrictEqual([call('a')]);

    // The arguments changed and the saved key names did not.
    const edited = await save([call('a')]);
    const now = { options: 'none', extra: { y: 1 }, zip: ['75001'] };
    await store.db.none(
      `UPDATE ${table} SET snapshot = jsonb_set(snapshot, '{context,llm,output,0,args}', $2::jsonb) WHERE run_id = $1`,
      [edited, JSON.stringify(now)],
    );
    expect(await load(edited)).toStrictEqual([call('a', now)]);
    for (const broken of ['{"keys": []}', '{"keys": null}', '{"keys": [1, null, [["zip"]], {"a": 1}]}']) {
      await store.db.none(
        `UPDATE ${table} SET snapshot = jsonb_set(snapshot, '{context,llm,output,0,__argsKeys}', $2::jsonb) WHERE run_id = $1`,
        [edited, broken],
      );
      expect(await load(edited)).toStrictEqual([call('a', now)]);
    }

    // An earlier version saved a run whose own data has a field of that name.
    for (const own of [5, 'zip', ['x'], { a: 1 }]) {
      await store.db.none(
        `UPDATE ${table} SET snapshot = jsonb_set(snapshot, '{context,llm,output,0,__argsKeys}', $2::jsonb) WHERE run_id = $1`,
        [edited, JSON.stringify(own)],
      );
      expect(await load(edited)).toStrictEqual([{ ...call('a', now), __argsKeys: own }]);
    }
  });
});
