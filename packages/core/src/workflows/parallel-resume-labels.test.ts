import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../mastra';
import { cloneRunData } from '../storage/domains/workflows/inmemory';
import { MockStore } from '../storage/mock';
import { createWorkflow } from './create';
import { createWorkflowStateReader } from './state-reader';
import { createStep } from './workflow';

/**
 * When several steps are suspended with resume labels and only one of them is
 * resumed, the labels of the steps that are still suspended must stay in the
 * stored run so later label-based resumes reach the right step.
 */

const approvalSchemas = {
  inputSchema: z.object({}),
  outputSchema: z.object({ approvedBy: z.string() }),
  suspendSchema: z.object({ step: z.string() }),
  resumeSchema: z.object({ approvedBy: z.string() }),
};

function createApprovalStep(id: string) {
  return createStep({
    id,
    ...approvalSchemas,
    execute: async ({ resumeData, suspend }) => {
      if (!resumeData) {
        await suspend({ step: id }, { resumeLabel: `approve-${id}` });
        return { approvedBy: '' };
      }
      return { approvedBy: resumeData.approvedBy };
    },
  });
}

function createParallelWorkflow(id: string) {
  const a = createApprovalStep('a');
  const b = createApprovalStep('b');
  const c = createApprovalStep('c');
  const workflow = createWorkflow({
    id,
    inputSchema: z.object({}),
    outputSchema: z.any(),
    steps: [a, b, c],
    options: { validateInputs: false },
  })
    .parallel([a, b, c])
    .commit();
  const storage = new MockStore();
  new Mastra({ logger: false, storage, workflows: { [id]: workflow } });
  return workflow;
}

async function readLabels(workflow: { getWorkflowRunById: (runId: string) => Promise<any> }, runId: string) {
  const run = await workflow.getWorkflowRunById(runId);
  const reader = createWorkflowStateReader(run);
  return { reader, labels: Object.keys(reader.getResumeLabels()).sort() };
}

describe('resume labels of still-suspended steps survive a partial resume', () => {
  it('keeps sibling labels in a parallel block so recovery by label resumes the right step', async () => {
    const workflow = createParallelWorkflow('parallel-label-recovery');
    const run = await workflow.createRun();
    const started = await run.start({ inputData: {} });
    expect(started.status).toBe('suspended');

    const approvals: Array<[string, string, string[]]> = [
      ['approve-a', 'alice', ['approve-a', 'approve-b', 'approve-c']],
      ['approve-c', 'carol', ['approve-b', 'approve-c']],
      ['approve-b', 'bob', ['approve-b']],
    ];

    let result: any;
    for (const [label, approvedBy, expectedLabels] of approvals) {
      const { reader, labels } = await readLabels(workflow, run.runId);
      expect(labels).toEqual(expectedLabels);

      const recovered = await workflow.createRun({ runId: run.runId });
      result = await recovered.resume({
        step: reader.getResumeLabel(label)?.stepId ?? reader.getSuspendedStep()?.path,
        resumeData: { approvedBy },
      } as any);
    }

    expect(result.status).toBe('success');
    expect(result.result).toEqual({
      a: { approvedBy: 'alice' },
      b: { approvedBy: 'bob' },
      c: { approvedBy: 'carol' },
    });

    const { labels } = await readLabels(workflow, run.runId);
    expect(labels).toEqual([]);
  });

  it('keeps sibling labels when resuming by label', async () => {
    const workflow = createParallelWorkflow('parallel-label-resume');
    const run = await workflow.createRun();
    await run.start({ inputData: {} });

    const first = await run.resume({ label: 'approve-b', resumeData: { approvedBy: 'bob' } });
    expect(first.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-a', 'approve-c']);

    const second = await run.resume({ label: 'approve-c', resumeData: { approvedBy: 'carol' } });
    expect(second.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-a']);

    const last = await run.resume({ label: 'approve-a', resumeData: { approvedBy: 'alice' } });
    expect(last.status).toBe('success');
    expect((last as any).result).toEqual({
      a: { approvedBy: 'alice' },
      b: { approvedBy: 'bob' },
      c: { approvedBy: 'carol' },
    });
  });

  it('keeps a resumed step label when that step suspends again', async () => {
    const twice = createStep({
      id: 'twice',
      ...approvalSchemas,
      execute: async ({ resumeData, suspend, suspendData }) => {
        if (!resumeData || !(suspendData as any)?.second) {
          await suspend({ step: 'twice', second: !!resumeData } as any, { resumeLabel: 'approve-twice' });
          return { approvedBy: '' };
        }
        return { approvedBy: resumeData.approvedBy };
      },
    });
    const other = createApprovalStep('other');
    const workflow = createWorkflow({
      id: 'parallel-label-resuspend',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      steps: [twice, other],
      options: { validateInputs: false },
    })
      .parallel([twice, other])
      .commit();
    new Mastra({ logger: false, storage: new MockStore(), workflows: { 'parallel-label-resuspend': workflow } });

    const run = await workflow.createRun();
    await run.start({ inputData: {} });

    const resumed = await run.resume({ label: 'approve-twice', resumeData: { approvedBy: 'first' } });
    expect(resumed.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-other', 'approve-twice']);
  });

  it('keeps sibling labels in a conditional block with several suspended branches', async () => {
    const a = createApprovalStep('a');
    const b = createApprovalStep('b');
    const workflow = createWorkflow({
      id: 'branch-label-resume',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      steps: [a, b],
      options: { validateInputs: false },
    })
      .branch([
        [async () => true, a],
        [async () => true, b],
      ])
      .commit();
    new Mastra({ logger: false, storage: new MockStore(), workflows: { 'branch-label-resume': workflow } });

    const run = await workflow.createRun();
    const started = await run.start({ inputData: {} });
    expect(started.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-a', 'approve-b']);

    const first = await run.resume({ label: 'approve-b', resumeData: { approvedBy: 'bob' } });
    expect(first.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-a']);

    const last = await run.resume({ label: 'approve-a', resumeData: { approvedBy: 'alice' } });
    expect(last.status).toBe('success');
    expect((last as any).result).toEqual({ a: { approvedBy: 'alice' }, b: { approvedBy: 'bob' } });
  });

  it('keeps the label of a suspended nested workflow when a sibling step is resumed', async () => {
    const inner = createApprovalStep('inner');
    const nested = createWorkflow({
      id: 'nested-approval',
      inputSchema: z.object({}),
      outputSchema: z.object({ approvedBy: z.string() }),
      steps: [inner],
      options: { validateInputs: false },
    })
      .then(inner)
      .commit();
    const plain = createApprovalStep('plain');
    const workflow = createWorkflow({
      id: 'parallel-nested-label',
      inputSchema: z.object({}),
      outputSchema: z.any(),
      steps: [nested, plain],
      options: { validateInputs: false },
    })
      .parallel([nested, plain])
      .commit();
    new Mastra({ logger: false, storage: new MockStore(), workflows: { 'parallel-nested-label': workflow } });

    const run = await workflow.createRun();
    await run.start({ inputData: {} });
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-inner', 'approve-plain']);

    const first = await run.resume({ label: 'approve-plain', resumeData: { approvedBy: 'pat' } });
    expect(first.status).toBe('suspended');
    expect((await readLabels(workflow, run.runId)).labels).toEqual(['approve-inner']);

    const last = await run.resume({ label: 'approve-inner', resumeData: { approvedBy: 'ivy' } });
    expect(last.status).toBe('success');
    expect((last as any).result).toEqual({
      'nested-approval': { approvedBy: 'ivy' },
      plain: { approvedBy: 'pat' },
    });
  });
});

const RUN_TABLES = ['workflows', 'workflowRunHeaders', 'workflowRunEntries'] as const;
type RunTables = Record<(typeof RUN_TABLES)[number], Map<string, any>>;

async function runTablesOf(storage: MockStore): Promise<RunTables> {
  return ((await storage.getStore('workflows')) as any).db;
}

function copyRunTables(tables: RunTables): RunTables {
  return Object.fromEntries(RUN_TABLES.map(table => [table, cloneRunData(tables[table])])) as RunTables;
}

function restoreRunTables(tables: RunTables, copy: RunTables) {
  for (const table of RUN_TABLES) {
    tables[table].clear();
    for (const [key, value] of copy[table]) tables[table].set(key, value);
  }
}

describe.each([1, 2] as const)(
  'resume labels survive restart() after a crash mid-resume (storage v%s)',
  storageVersion => {
    /** `a` hangs (the process "dies") when `crash` is given and `a` is resumed. */
    function build(id: string, stepIds: string[], crash?: () => Promise<void>) {
      const steps = stepIds.map(stepId =>
        createStep({
          id: stepId,
          ...approvalSchemas,
          execute: async ({ resumeData, suspend }) => {
            if (!resumeData) {
              await suspend({ step: stepId }, { resumeLabel: `approve-${stepId}` });
              return { approvedBy: '' };
            }
            if (stepId === 'a' && crash) {
              await crash();
              await new Promise(() => {});
            }
            return { approvedBy: resumeData.approvedBy };
          },
        }),
      );
      const workflow = createWorkflow({
        id,
        inputSchema: z.object({}),
        outputSchema: z.any(),
        steps,
        options: { validateInputs: false, storageVersion },
      });
      return (steps.length > 1 ? workflow.parallel(steps) : workflow.then(steps[0]!)).commit();
    }

    async function crashMidResumeOfA(id: string, stepIds: string[]) {
      const storage = new MockStore();
      let crashTables: RunTables | undefined;
      let crashed!: () => void;
      const crashReached = new Promise<void>(resolve => (crashed = resolve));
      const first = build(id, stepIds, async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        crashTables = copyRunTables(await runTablesOf(storage));
        crashed();
      });
      new Mastra({ logger: false, storage, workflows: { [id]: first } });

      const run = await first.createRun();
      expect((await run.start({ inputData: {} })).status).toBe('suspended');
      void run.resume({ label: 'approve-a', resumeData: { approvedBy: 'alice' } });
      await crashReached;

      const freshStorage = new MockStore();
      const second = build(id, stepIds);
      new Mastra({ logger: false, storage: freshStorage, workflows: { [id]: second } });
      restoreRunTables(await runTablesOf(freshStorage), crashTables!);
      const checkpoint = await (await freshStorage.getStore('workflows'))!.loadWorkflowSnapshot({
        workflowName: id,
        runId: run.runId,
      });
      expect(checkpoint?.status).toBe('running');
      return { workflow: second, runId: run.runId, checkpoint };
    }

    it('keeps the label of a sibling that is still suspended', async () => {
      const { workflow, runId, checkpoint } = await crashMidResumeOfA(`restart-labels-v${storageVersion}`, ['a', 'b']);
      expect(Object.keys(checkpoint?.resumeLabels ?? {})).toEqual(['approve-b']);

      const restarted = await (await workflow.createRun({ runId })).restart();
      expect(restarted.status).toBe('suspended');
      expect((await readLabels(workflow, runId)).labels).toEqual(['approve-b']);

      const { reader } = await readLabels(workflow, runId);
      const resumed = await (
        await workflow.createRun({ runId })
      ).resume({ step: reader.getResumeLabel('approve-b')!.stepId, resumeData: { approvedBy: 'bob' } });
      expect(resumed.status).toBe('success');
      if (resumed.status === 'success') {
        expect(resumed.result).toEqual({ a: { approvedBy: 'alice' }, b: { approvedBy: 'bob' } });
      }
      expect((await readLabels(workflow, runId)).labels).toEqual([]);
    });

    it('leaves no label behind when the restarted run finishes', async () => {
      const { workflow, runId } = await crashMidResumeOfA(`restart-labels-single-v${storageVersion}`, ['a']);

      const restarted = await (await workflow.createRun({ runId })).restart();
      expect(restarted.status).toBe('success');
      expect((await readLabels(workflow, runId)).labels).toEqual([]);
    });
  },
);

describe.each([1, 2] as const)('foreach resume labels after restart() (storage v%s)', storageVersion => {
  /**
   * First process (all items run at once): item 0 suspends with `L0`, item 1 succeeds and is
   * checkpointed, then the process dies while item 2 runs.
   * Second process: item 0 completes on the rerun and item 2 suspends with `L2`.
   */
  function build(id: string, firstProcess?: { crash: () => Promise<void> }) {
    const item = createStep({
      id: 'item',
      inputSchema: z.number(),
      outputSchema: z.number(),
      execute: async ({ inputData, suspend }) => {
        if (firstProcess && inputData === 0) {
          await suspend({}, { resumeLabel: 'L0' });
          return 0;
        }
        if (inputData === 1) await new Promise(resolve => setTimeout(resolve, 5));
        if (firstProcess && inputData === 2) {
          await new Promise(resolve => setTimeout(resolve, 30));
          await firstProcess.crash();
          await new Promise(() => {});
        }
        if (!firstProcess && inputData === 2) {
          await suspend({}, { resumeLabel: 'L2' });
          return 0;
        }
        return inputData;
      },
    });
    return createWorkflow({
      id,
      inputSchema: z.array(z.number()),
      outputSchema: z.any(),
      steps: [item],
      options: { validateInputs: false, storageVersion },
    })
      .foreach(item, { concurrency: 3 })
      .commit();
  }

  it('drops the label of an iteration that completes on the rerun', async () => {
    const id = `foreach-restart-labels-v${storageVersion}`;
    const storage = new MockStore();
    let crashTables: RunTables | undefined;
    let crashed!: () => void;
    const crashReached = new Promise<void>(resolve => (crashed = resolve));
    const first = build(id, {
      crash: async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        crashTables = copyRunTables(await runTablesOf(storage));
        crashed();
      },
    });
    new Mastra({ logger: false, storage, workflows: { [id]: first } });
    const run = await first.createRun();
    void run.start({ inputData: [0, 1, 2] });
    await crashReached;

    const freshStorage = new MockStore();
    const second = build(id);
    new Mastra({ logger: false, storage: freshStorage, workflows: { [id]: second } });
    restoreRunTables(await runTablesOf(freshStorage), crashTables!);
    const checkpoint = await (await freshStorage.getStore('workflows'))!.loadWorkflowSnapshot({
      workflowName: id,
      runId: run.runId,
    });
    expect(Object.keys(checkpoint?.resumeLabels ?? {})).toEqual(['L0']);

    const restarted = await (await second.createRun({ runId: run.runId })).restart();
    expect(restarted.status).toBe('suspended');
    expect((await readLabels(second, run.runId)).labels).toEqual(['L2']);
  });
});
