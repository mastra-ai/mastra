import { serve as serveHono } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { Mastra } from '@mastra/core/mastra';
import { DefaultStorage } from '@mastra/libsql';
import { execa } from 'execa';
import type { ResultPromise } from 'execa';
import { Hono } from 'hono';
import { Inngest } from 'inngest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ensureInngestCliBinary } from './__tests__/inngest-cli';
import { init, serve as inngestServe } from './index';

/**
 * Regression coverage for #23182: resuming a step that suspended inside a
 * nested workflow when the resume addresses only the outer (nested workflow)
 * step id — the form label-based resume dispatches. The failures only manifest
 * across Inngest's multi-pass replay of the parent function, so these tests run
 * against a real inngest-cli dev server instead of mocks:
 *
 * 1. Core strips `suspendPayload` from persisted step results before re-entry
 *    (omitPriorCompletionFields), so on a replay pass the engine can no longer
 *    read the child's run id from `__workflow_meta`. It used to invent a random
 *    one, the child snapshot lookup missed, and resume failed with
 *    "No suspended steps found in nested workflow: ...". The child run id is now
 *    derived from the parent's run id, matching the default engine.
 * 2. When the child finishes, Inngest re-executes the resume block to deliver
 *    the memoized invoke result. The child is no longer suspended on that pass;
 *    the engine now replays the memoized invoke instead of throwing.
 */

const DEV_SERVER_PORT = 4210;
const HANDLER_PORT = 4211;
const APP_ID = 'nested-resume-regression';

let devServer: ResultPromise | null = null;
let handlerServer: ServerType | null = null;

const suspectSchema = z.object({ suspect: z.string() });

function buildWorkflows(inngest: Inngest) {
  const { createWorkflow, createStep } = init(inngest);

  // Scenario 1: resume addressed by only the nested workflow id.
  const innerStepAction = vi.fn().mockImplementation(async ({ resumeData, suspend }) => {
    if (!resumeData?.suspect) {
      return await suspend({ message: 'What is the suspect?' });
    }
    return { suspect: resumeData.suspect };
  });
  const innerStep = createStep({
    id: 'inner-step',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
    suspendSchema: z.object({ message: z.string() }),
    resumeSchema: suspectSchema,
    execute: innerStepAction,
  });
  const innerWorkflow = createWorkflow({
    id: 'outer-id-inner-wf',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
  })
    .then(innerStep)
    .commit();
  const outerIdWorkflow = createWorkflow({
    id: 'outer-id-main-wf',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
  })
    .then(innerWorkflow)
    .commit();

  // Scenario 2: resume addressed by resume label (resolves to the outer step id).
  const labelStepAction = vi.fn().mockImplementation(async ({ resumeData, suspend }) => {
    if (!resumeData?.suspect) {
      return await suspend({ message: 'Approve the suspect?' }, { resumeLabel: 'nested-approve-23182' });
    }
    return { suspect: resumeData.suspect };
  });
  const labelStep = createStep({
    id: 'label-step',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
    suspendSchema: z.object({ message: z.string() }),
    resumeSchema: suspectSchema,
    execute: labelStepAction,
  });
  const labelInnerWorkflow = createWorkflow({
    id: 'label-inner-wf',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
  })
    .then(labelStep)
    .commit();
  const labelWorkflow = createWorkflow({
    id: 'label-main-wf',
    inputSchema: suspectSchema,
    outputSchema: suspectSchema,
  })
    .then(labelInnerWorkflow)
    .commit();

  // Scenario 3: a foreach whose nested workflow suspends once per item.
  const itemSchema = z.object({ id: z.number() });
  const answerSchema = z.object({ id: z.number(), note: z.string() });
  const askStep = createStep({
    id: 'ask-step',
    inputSchema: itemSchema,
    outputSchema: answerSchema,
    suspendSchema: z.object({ id: z.number() }),
    resumeSchema: z.object({ note: z.string() }),
    execute: async ({ inputData, resumeData, suspend }) => {
      if (!resumeData) return await suspend({ id: inputData.id });
      return { id: inputData.id, note: resumeData.note };
    },
  });
  const foreachInnerWorkflow = createWorkflow({
    id: 'foreach-inner-wf',
    inputSchema: itemSchema,
    outputSchema: answerSchema,
  })
    .then(askStep)
    .commit();
  const foreachWorkflow = createWorkflow({
    id: 'foreach-main-wf',
    inputSchema: z.array(itemSchema),
    outputSchema: z.array(answerSchema),
  })
    .foreach(foreachInnerWorkflow, { concurrency: 1 })
    .commit();

  // Scenario 4: a parallel foreach whose nested workflows are all suspended at once.
  const moveSchema = z.object({ id: z.string() });
  const movedSchema = z.object({ id: z.string(), outcome: z.string() });
  const movedItems: { runId: string; id: string }[] = [];
  const moveStep = createStep({
    id: 'move-step',
    inputSchema: moveSchema,
    outputSchema: movedSchema,
    suspendSchema: moveSchema,
    resumeSchema: z.object({ outcomes: z.record(z.string(), z.string()) }),
    execute: async ({ inputData, resumeData, suspend, runId }) => {
      if (!resumeData) return await suspend({ id: inputData.id });
      movedItems.push({ runId, id: inputData.id });
      return { id: inputData.id, outcome: resumeData.outcomes[inputData.id]! };
    },
  });
  const parallelInnerWorkflow = createWorkflow({
    id: 'parallel-inner-wf',
    inputSchema: moveSchema,
    outputSchema: movedSchema,
  })
    .then(moveStep)
    .commit();
  const parallelForeachWorkflow = createWorkflow({
    id: 'parallel-main-wf',
    inputSchema: z.array(moveSchema),
    outputSchema: z.array(movedSchema),
  })
    .foreach(parallelInnerWorkflow, { concurrency: 3 })
    .commit();

  // Scenario 5: a parallel foreach over a plain step, where quick retries overtake slower items.
  const retriedItems: { runId: string; id: string }[] = [];
  const attemptedItems = new Set<string>();
  const retryStep = createStep({
    id: 'retry-step',
    inputSchema: moveSchema,
    outputSchema: moveSchema,
    retries: 1,
    execute: async ({ inputData, runId }) => {
      const attemptKey = `${runId}:${inputData.id}`;
      const isFirstAttempt = !attemptedItems.has(attemptKey);
      attemptedItems.add(attemptKey);
      if (['a', 'c', 'e'].includes(inputData.id) && isFirstAttempt) throw new Error('first attempt fails');
      await new Promise(resolve => setTimeout(resolve, 300 + Math.random() * 300));
      retriedItems.push({ runId, id: inputData.id });
      return { id: inputData.id };
    },
  });
  const retryForeachWorkflow = createWorkflow({
    id: 'retry-main-wf',
    inputSchema: z.array(moveSchema),
    outputSchema: z.array(moveSchema),
    // The delay lets other items reach Inngest first, so a retry arrives out of order.
    retryConfig: { attempts: 0, delay: 60 },
  })
    .foreach(retryStep, { concurrency: 3 })
    .commit();

  return {
    outerIdWorkflow,
    labelWorkflow,
    foreachWorkflow,
    parallelForeachWorkflow,
    retryForeachWorkflow,
    retriedItems,
    movedItems,
    innerStepAction,
    labelStepAction,
  };
}

async function waitForFunctionRegistration(expectedFnIds: string[], maxAttempts = 30): Promise<void> {
  const matches = (id: string, candidate: string) =>
    candidate === id || candidate.endsWith(`-${id}`) || candidate.endsWith(`.${id}`);
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(`http://localhost:${DEV_SERVER_PORT}/dev`);
      const data = await response.json();
      const fns = (data.functions ?? []) as Array<{ slug?: string; id?: string; name?: string }>;
      const candidates = fns.flatMap(f => [f.slug, f.id, f.name].filter(Boolean) as string[]);
      if (expectedFnIds.every(id => candidates.some(c => matches(id, c)))) return;
      if (i === Math.floor(maxAttempts / 3)) {
        // Re-trigger registration mid-wait in case the first PUT raced startup.
        await fetch(`http://localhost:${HANDLER_PORT}/inngest/api`, { method: 'PUT' }).catch(() => {});
      }
    } catch {
      // Keep trying.
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for function registration: ${expectedFnIds.join(', ')}`);
}

let workflows!: ReturnType<typeof buildWorkflows>;
let mastra!: Mastra;

/** Saves each function run's first step the way releases without per-item operation ids did. */
let startRunsOnOlderRelease = false;
const operationIds: { runId: string; id: string }[] = [];

function interceptSteps(inngest: Inngest) {
  const createFunction = inngest.createFunction.bind(inngest) as (options: any, handler: any) => any;
  (inngest as any).createFunction = (options: any, handler: any) =>
    createFunction(options, (ctx: any) => {
      const run = async (id: string, fn: () => Promise<any>) => {
        operationIds.push({ runId: ctx.event.data.runId, id });
        return ctx.step.run(id, async () => {
          const result = await fn();
          return startRunsOnOlderRelease && id.endsWith('-main-wf.span.start') ? undefined : result;
        });
      };
      const step = new Proxy(ctx.step, { get: (target, key) => (key === 'run' ? run : target[key]) });
      return handler({ ...ctx, step });
    });
}

beforeAll(async () => {
  const inngest = new Inngest({
    id: APP_ID,
    baseUrl: `http://localhost:${DEV_SERVER_PORT}`,
  });

  interceptSteps(inngest);
  workflows = buildWorkflows(inngest);

  mastra = new Mastra({
    logger: false,
    storage: new DefaultStorage({
      id: 'nested-resume-test-storage',
      url: ':memory:',
    }),
    workflows: {
      outerIdWorkflow: workflows.outerIdWorkflow,
      labelWorkflow: workflows.labelWorkflow,
      foreachWorkflow: workflows.foreachWorkflow,
      parallelForeachWorkflow: workflows.parallelForeachWorkflow,
      retryForeachWorkflow: workflows.retryForeachWorkflow,
    } as any,
  });

  // Start the handler server FIRST so the dev server can sync with it.
  const app = new Hono();
  const inngestHandler = inngestServe({ mastra, inngest });
  app.use('/inngest/api', async c => inngestHandler(c));
  handlerServer = serveHono({
    fetch: app.fetch,
    port: HANDLER_PORT,
  });

  // Reuse an already-running dev server on our port (e.g. left over from a
  // previous crashed run); otherwise spawn one. Same pattern as the shared
  // harness in index.test.ts.
  let devServerAlreadyRunning = false;
  try {
    const response = await fetch(`http://localhost:${DEV_SERVER_PORT}/dev`, { signal: AbortSignal.timeout(1000) });
    devServerAlreadyRunning = response.ok;
  } catch {
    // Not running yet.
  }

  if (!devServerAlreadyRunning) {
    devServer = execa(
      ensureInngestCliBinary(),
      [
        'dev',
        '-p',
        String(DEV_SERVER_PORT),
        '-u',
        `http://localhost:${HANDLER_PORT}/inngest/api`,
        '--poll-interval=1',
        '--retry-interval=1',
      ],
      { cwd: import.meta.dirname, stdio: 'ignore', reject: false },
    );
    for (let i = 0; i < 60; i++) {
      try {
        const response = await fetch(`http://localhost:${DEV_SERVER_PORT}/dev`);
        if (response.ok) break;
      } catch {
        // Keep trying.
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  // Trigger registration, then wait until the dev server sees our functions.
  await fetch(`http://localhost:${HANDLER_PORT}/inngest/api`, { method: 'PUT' }).catch(() => {});
  await waitForFunctionRegistration([
    'workflow.outer-id-main-wf',
    'workflow.label-main-wf',
    'workflow.foreach-main-wf',
    'workflow.parallel-main-wf',
    'workflow.retry-main-wf',
  ]);
}, 120_000);

afterAll(async () => {
  handlerServer?.close();
  handlerServer = null;
  if (devServer) {
    devServer.kill();
    devServer = null;
  }
});

describe('nested workflow suspend/resume (#23182)', () => {
  it('resumes a suspended child step when addressed by only the nested workflow id', async () => {
    const { outerIdWorkflow, innerStepAction } = workflows;

    const run = await outerIdWorkflow.createRun();
    const initialResult = await run.start({ inputData: { suspect: 'initial-suspect' } });
    expect(initialResult.status).toBe('suspended');

    // Only the outer step id — the engine must restore the suspended child path
    // from the child's snapshot, found under the parent's run id even after core
    // stripped suspendPayload, and replay the memoized invoke on the delivery pass.
    const resumeResult = await run.resume({
      step: ['outer-id-inner-wf'],
      resumeData: { suspect: 'resumed-suspect' },
    });

    expect(innerStepAction).toHaveBeenCalledTimes(2);
    expect(resumeResult).toMatchObject({
      status: 'success',
      result: { suspect: 'resumed-suspect' },
    });
    expect(resumeResult.steps['outer-id-inner-wf']).toMatchObject({ status: 'success' });
  });

  it('resumes a suspended child step by resume label', async () => {
    const { labelWorkflow, labelStepAction } = workflows;

    const run = await labelWorkflow.createRun();
    const initialResult = await run.start({ inputData: { suspect: 'initial-suspect' } });
    expect(initialResult.status).toBe('suspended');

    const resumeResult = await run.resume({
      label: 'nested-approve-23182',
      resumeData: { suspect: 'labeled-suspect' },
    });

    expect(labelStepAction).toHaveBeenCalledTimes(2);
    expect(resumeResult).toMatchObject({
      status: 'success',
      result: { suspect: 'labeled-suspect' },
    });
    expect(resumeResult.steps['label-inner-wf']).toMatchObject({ status: 'success' });
  });

  it('runs every foreach item when the nested workflow suspends once per item (#30938)', async () => {
    const run = await workflows.foreachWorkflow.createRun();
    let result = await run.start({ inputData: [{ id: 1 }, { id: 2 }, { id: 3 }] });

    for (const id of [1, 2, 3]) {
      expect(result.status, `before item ${id} is answered`).toBe('suspended');
      result = await run.resume({ step: ['foreach-inner-wf'], resumeData: { note: `note ${id}` } });
    }

    expect(result).toMatchObject({
      status: 'success',
      result: [
        { id: 1, note: 'note 1' },
        { id: 2, note: 'note 2' },
        { id: 3, note: 'note 3' },
      ],
    });
  }, 60_000);

  it('gives each parallel foreach item its own result after one resume (#32790)', async () => {
    const run = await workflows.parallelForeachWorkflow.createRun();
    const initialResult = await run.start({ inputData: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    expect(initialResult.status).toBe('suspended');

    const resumeResult = await run.resume({
      step: ['parallel-inner-wf'],
      resumeData: { outcomes: { a: 'moved a', b: 'moved b', c: 'moved c' } },
    });

    expect(resumeResult).toMatchObject({
      status: 'success',
      result: [
        { id: 'a', outcome: 'moved a' },
        { id: 'b', outcome: 'moved b' },
        { id: 'c', outcome: 'moved c' },
      ],
    });
  }, 60_000);

  // Each item reads its child's snapshot before invoking it, so a database with variable latency
  // changes the order in which items reach Inngest between replays.
  it('keeps each parallel foreach item paired with its own result when storage reads vary in speed (#24044)', async () => {
    const { parallelForeachWorkflow, movedItems } = workflows;
    const workflowsStore = (await mastra.getStorage()!.getStore('workflows'))!;
    const loadWorkflowSnapshot = workflowsStore.loadWorkflowSnapshot.bind(workflowsStore);
    const loadSpy = vi.spyOn(workflowsStore, 'loadWorkflowSnapshot').mockImplementation(async args => {
      if (args.workflowName === 'parallel-inner-wf') {
        await new Promise(resolve => setTimeout(resolve, Math.random() * 40));
      }
      return loadWorkflowSnapshot(args);
    });

    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        const run = await parallelForeachWorkflow.createRun();
        const initialResult = await run.start({ inputData: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
        expect(initialResult.status).toBe('suspended');

        await run.resume({
          step: ['parallel-inner-wf'],
          resumeData: { outcomes: { a: 'moved a', b: 'moved b', c: 'moved c' } },
        });

        // resume() can return before the run settles, so assert on the persisted run.
        await vi.waitFor(
          async () => {
            expect(await parallelForeachWorkflow.getWorkflowRunById(run.runId)).toMatchObject({
              status: 'success',
              result: [
                { id: 'a', outcome: 'moved a' },
                { id: 'b', outcome: 'moved b' },
                { id: 'c', outcome: 'moved c' },
              ],
            });
          },
          { timeout: 8_000, interval: 100 },
        );
        // Each item's child run id is derived from the parent's.
        const movedInRun = movedItems.filter(item => item.runId.startsWith(run.runId)).map(item => item.id);
        expect(movedInRun.sort()).toEqual(['a', 'b', 'c']);
      }
    } finally {
      loadSpy.mockRestore();
    }
  }, 90_000);

  it('keeps each parallel foreach item paired with its own result when some items retry (#24044)', async () => {
    const { retryForeachWorkflow, retriedItems } = workflows;
    const items = [...'abcdefgh'].map(id => ({ id }));

    for (let attempt = 0; attempt < 3; attempt++) {
      const run = await retryForeachWorkflow.createRun();
      expect(await run.start({ inputData: items })).toMatchObject({ status: 'success', result: items });
      const finished = retriedItems.filter(item => item.runId === run.runId).map(item => item.id);
      expect(finished.sort()).toEqual([...'abcdefgh']);
    }
  }, 90_000);

  // Changing the ids mid-run would lose the finished items: they would run again, or fail the run.
  it('keeps the shared operation ids for a run that an older release started (#24044)', async () => {
    const { retryForeachWorkflow } = workflows;
    const startRun = async () => {
      const run = await retryForeachWorkflow.createRun();
      const { status } = await run.start({ inputData: [{ id: 'x' }, { id: 'y' }] });
      const ids = operationIds.filter(operation => operation.runId === run.runId).map(operation => operation.id);
      const itemIds = ids.filter(id => /^workflow\.retry-main-wf\.step\.retry-step(\.foreach\.\d+)?$/.test(id));
      return { status, itemIds: [...new Set(itemIds)].sort() };
    };

    startRunsOnOlderRelease = true;
    try {
      expect(await startRun()).toEqual({
        status: 'success',
        itemIds: ['workflow.retry-main-wf.step.retry-step'],
      });
    } finally {
      startRunsOnOlderRelease = false;
    }

    expect(await startRun()).toEqual({
      status: 'success',
      itemIds: ['workflow.retry-main-wf.step.retry-step.foreach.0', 'workflow.retry-main-wf.step.retry-step.foreach.1'],
    });
  }, 60_000);
});
