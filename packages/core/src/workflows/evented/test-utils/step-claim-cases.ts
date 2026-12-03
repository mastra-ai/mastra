/**
 * Shared cases for the store writes an evented storage v2 leaf step makes when its `step.run` is
 * handled: the "step running" write carries the run's header claim, so the claim is not a write of
 * its own. Run them against each storage: stores with workflow step guards take the guarded write.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { MastraStorage } from '../../../storage';
import { WorkflowsStorage } from '../../../storage/domains/workflows/base';
import type { WorkflowRunHeader } from '../../../storage/domains/workflows/journal';
import type { StepResult } from '../../types';
import { createStep, createWorkflow } from '..';

const Num = z.object({ n: z.number() });

/** The fenced writes a storage v2 run of `steps` chained steps makes, by store method. */
async function writesFor(storage: MastraStorage, steps: number) {
  const inc = (id: string) =>
    createStep({
      id,
      inputSchema: Num,
      outputSchema: Num,
      execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
    });
  let builder: any = createWorkflow({
    id: `step-claim-${steps}`,
    inputSchema: Num,
    outputSchema: Num,
    options: { storageVersion: 2 },
  });
  for (let i = 0; i < steps; i++) builder = builder.then(inc(`inc-${i}`));
  const workflow = builder.commit();

  const store = (await storage.getStore('workflows'))!;
  const methods = [
    'appendWorkflowRunEntries',
    'appendWorkflowRunEntriesContinuing',
    'updateWorkflowRunHeader',
    'writeWorkflowRunCheckpoint',
    'mergeWorkflowRunStepResult',
  ] as const;
  const spies = methods.map(method => vi.spyOn(store, method));
  // `vi.spyOn` hands back the spy already installed, typed for this method alone. Stores with step
  // guards override `appendWorkflowRunEntriesContinuing`, so each of its calls is one write.
  const appends = vi.spyOn(store, 'appendWorkflowRunEntries');
  const continuing = vi.spyOn(store, 'appendWorkflowRunEntriesContinuing');
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub: new EventEmitterPubSub() });
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    const result = await run.start({ inputData: { n: 0 } });
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ n: steps });
    const claims = [...appends.mock.calls, ...continuing.mock.calls].filter(([args]) => args.headerPatch);
    return {
      ...Object.fromEntries(methods.map((method, i) => [method, spies[i]!.mock.calls.length])),
      claimsInAppend: claims.length,
      guardedClaims: claims.filter(([args]) => args.startGuard).length,
    } as Record<(typeof methods)[number] | 'claimsInAppend' | 'guardedClaims', number>;
  } finally {
    await mastra.stopWorkers();
    spies.forEach(spy => spy.mockRestore());
  }
}

/**
 * Runs `first` then `second` on storage v2 and ends the run with `endedStatus` while `second`'s
 * `step.run` is handled: inside the store call that carries `second`'s running write and claim,
 * just before it runs. Resolves once the engine logs that it won't run the step.
 */
async function endRunBeforeClaim(storage: MastraStorage, endedStatus: 'success' | 'failed') {
  const executed: string[] = [];
  const step = (id: string) =>
    createStep({
      id,
      inputSchema: Num,
      outputSchema: Num,
      execute: async ({ inputData }) => {
        executed.push(id);
        return inputData;
      },
    });
  const workflow = createWorkflow({
    id: `step-claim-ended-${endedStatus}`,
    inputSchema: Num,
    outputSchema: Num,
    options: { storageVersion: 2 },
  })
    .then(step('first'))
    .then(step('second'))
    .commit();

  const store = (await storage.getStore('workflows'))!;
  const append = store.appendWorkflowRunEntries.bind(store);
  const appendContinuing = store.appendWorkflowRunEntriesContinuing.bind(store);
  let ended: WorkflowRunHeader | undefined;
  const claimWrites: (Parameters<typeof append>[0] | Parameters<typeof appendContinuing>[0])[] = [];
  // Another process ends the run after this delivery's dispatch read it as running (so the
  // dispatcher's "Dropping a step event: the run already ended" check has passed) and before the
  // step's running write. `second` has never started and the delivery is its first, so a store's
  // start guard accepts it: only the claim, refused under the write's lock, can stop the step.
  // With step guards that write also marks `first`, through `appendWorkflowRunEntriesContinuing`.
  const endRun = async (args: (typeof claimWrites)[number]) => {
    if (args.steps.second?.status === 'running' && !ended) {
      claimWrites.push(args);
      const run = { workflowName: args.workflowName, runId: args.runId };
      await store.updateWorkflowRunHeader({ ...run, opts: { status: endedStatus } });
      ended = (await store.loadWorkflowRunHeader(run))!.header;
    }
  };
  const appends = vi.spyOn(store, 'appendWorkflowRunEntries').mockImplementation(async args => {
    await endRun(args);
    return append(args);
  });
  const continuingAppends = vi.spyOn(store, 'appendWorkflowRunEntriesContinuing').mockImplementation(async args => {
    await endRun(args);
    return appendContinuing(args);
  });
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub: new EventEmitterPubSub() });
  const warn = vi.spyOn(mastra.getLogger(), 'warn');
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    // The run never publishes its end (the process that ended it is simulated), so start() doesn't settle.
    void run.start({ inputData: { n: 0 } }).catch(() => {});
    const refusal = () => warn.mock.calls.find(([message]) => message === 'Not running a step: the run already ended');
    // Within the stores' 5 s test timeout, so a step that runs anyway fails on this instead.
    await vi
      .waitFor(
        () => {
          if (!refusal()) throw new Error('waiting for the refusal');
        },
        { timeout: 4_000 },
      )
      .catch(() => {});
    return {
      executed,
      claimWrites,
      refusal: refusal()?.[1],
      ended: ended!,
      stored: (await store.loadWorkflowRunHeader({ workflowName: workflow.id, runId: run.runId }))!.header,
    };
  } finally {
    await mastra.stopWorkers();
    appends.mockRestore();
    continuingAppends.mockRestore();
    warn.mockRestore();
  }
}

/**
 * Runs `first` on storage v2, then `second` (`chain`) or the parallel entry of `a` and `b`
 * (`parallel`), and returns the store's reads of `first`'s stored result (`loadWorkflowRunSteps`
 * calls naming it), the `appendWorkflowRunEntriesContinuing` calls, and `first` as stored while
 * its successor ran. A leaf start marks `first` in its running write; a control entry prunes it
 * by name. With `via: 'default'`, `appendWorkflowRunEntriesContinuing` runs the base class
 * default on the same store, as on a store that doesn't override it.
 */
async function predecessorReadsFor(storage: MastraStorage, via: 'store' | 'default', shape: 'chain' | 'parallel') {
  const store = (await storage.getStore('workflows'))!;
  let runId = '';
  let firstWhileSuccessorRan: StepResult<any, any, any, any> | undefined;
  const step = (id: string) =>
    createStep({ id, inputSchema: Num, outputSchema: Num, execute: async ({ inputData }) => inputData });
  // Read before the run ends: its end marks every finished step continued.
  const successor = (id: string) =>
    createStep({
      id,
      inputSchema: Num,
      outputSchema: Num,
      execute: async ({ inputData }) => {
        const stored = await store.loadWorkflowRun({ workflowName: workflow.id, runId, successfulSteps: 'full' });
        firstWhileSuccessorRan ??= stored!.steps.first as StepResult<any, any, any, any>;
        return inputData;
      },
    });
  const builder = createWorkflow({
    id: `step-claim-predecessor-${shape}-${via}`,
    inputSchema: Num,
    outputSchema: Num,
    options: { storageVersion: 2 },
  }).then(step('first'));
  const workflow =
    shape === 'chain'
      ? builder.then(successor('second')).commit()
      : builder
          .parallel([successor('a'), successor('b')])
          .then(createStep({ id: 'join', inputSchema: z.any(), outputSchema: Num, execute: async () => ({ n: 0 }) }))
          .commit();

  const reads = vi.spyOn(store, 'loadWorkflowRunSteps');
  const continuing = vi.spyOn(store, 'appendWorkflowRunEntriesContinuing');
  if (via === 'default') {
    continuing.mockImplementation(args =>
      WorkflowsStorage.prototype.appendWorkflowRunEntriesContinuing.call(store, args),
    );
  }
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub: new EventEmitterPubSub() });
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    runId = run.runId;
    expect(await run.start({ inputData: { n: 0 } })).toMatchObject({ status: 'success' });
    return {
      predecessorReads: reads.mock.calls.filter(([args]) => args.stepIds.includes('first')).length,
      continuing: continuing.mock.calls.map(([args]) => args),
      first: firstWhileSuccessorRan,
    };
  } finally {
    await mastra.stopWorkers();
    reads.mockRestore();
    continuing.mockRestore();
  }
}

export function describeStepClaimCases({
  getStorage,
  stepGuards,
}: {
  getStorage: () => MastraStorage;
  stepGuards: boolean;
}) {
  describe('evented storage v2 leaf step writes', () => {
    it('claims the run in the step running write, adding no header write per step', async () => {
      const one = await writesFor(getStorage(), 1);
      const four = await writesFor(getStorage(), 4);
      const extra = (method: keyof typeof one) => (four[method] - one[method]) / 3;

      // Per step: the running write (with the claim) and the result write. The claim used to be
      // an `updateWorkflowRunHeader` of its own.
      expect(extra('updateWorkflowRunHeader')).toBe(0);
      // With step guards, a step's running write also marks its predecessor, through
      // `appendWorkflowRunEntriesContinuing`.
      expect(extra('appendWorkflowRunEntries') + extra('appendWorkflowRunEntriesContinuing')).toBe(2);
      expect(extra('appendWorkflowRunEntriesContinuing')).toBe(stepGuards ? 1 : 0);
      expect(extra('claimsInAppend')).toBe(1);
      expect(extra('guardedClaims')).toBe(stepGuards ? 1 : 0);
    });

    it.each(['success', 'failed'] as const)(
      'does not run a step whose claim finds the run already ended (%s)',
      async endedStatus => {
        const { executed, claimWrites, refusal, ended, stored } = await endRunBeforeClaim(getStorage(), endedStatus);

        expect(executed).toEqual(['first']);
        // What stopped it is the claim carried by `second`'s running write (guarded on stores with
        // step guards, which accepted it), not the dispatcher's drop or the guard.
        expect(claimWrites).toEqual([
          expect.objectContaining({
            headerPatch: expect.objectContaining({ status: 'running', expectedStatus: 'running' }),
          }),
        ]);
        expect(!!claimWrites[0]!.startGuard).toBe(stepGuards);
        expect(refusal).toMatchObject({ type: 'workflow.step.run', storedStatus: endedStatus });
        // The refused claim left the ended header as the other process wrote it.
        expect(stored).toEqual(ended);
        expect(stored.status).toBe(endedStatus);
      },
    );

    // A step's start, or a control entry after it, marks its predecessor continued. The dispatch
    // holds the predecessor as a stub, and its stored result used to be loaded only to be written
    // back marked. Stores with step guards override `appendWorkflowRunEntriesContinuing`; the
    // `default` runs show what a guarded store that doesn't would do.
    describe.skipIf(!stepGuards)('marking the predecessor when a step starts', () => {
      const markedFirst = { status: 'success', output: { n: 0 }, metadata: { __continuationStarted: true } };

      it('does not read the predecessor stored result on a store that marks it itself', async () => {
        const { predecessorReads, continuing, first } = await predecessorReadsFor(getStorage(), 'store', 'chain');
        expect(predecessorReads).toBe(0);
        expect(continuing).toEqual([
          expect.objectContaining({
            steps: { second: expect.objectContaining({ status: 'running' }) },
            continued: { stepId: 'first', eventId: first!.metadata!.startedBy },
          }),
        ]);
        // Marked by `second`'s start: the run's end marks every finished step too.
        expect(first).toMatchObject(markedFirst);
      });

      it('reads it once through the default of a store that does not', async () => {
        const { predecessorReads, continuing, first } = await predecessorReadsFor(getStorage(), 'default', 'chain');
        expect(continuing).toEqual([
          expect.objectContaining({ continued: { stepId: 'first', eventId: first!.metadata!.startedBy } }),
        ]);
        expect(predecessorReads).toBe(1);
        expect(first).toMatchObject(markedFirst);
      });

      it('prunes the predecessor of a control entry by name, without reading its stored result', async () => {
        const { predecessorReads, continuing, first } = await predecessorReadsFor(getStorage(), 'store', 'parallel');
        expect(predecessorReads).toBe(0);
        expect(continuing).toEqual([
          expect.objectContaining({
            steps: {},
            continued: { stepId: 'first', eventId: first!.metadata!.startedBy },
            completionGuard: { eventId: first!.metadata!.startedBy, pruneOnly: true },
          }),
        ]);
        expect(first).toMatchObject(markedFirst);
      });
    });
  });
}
