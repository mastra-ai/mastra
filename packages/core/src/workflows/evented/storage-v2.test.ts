import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { runInRunFenceScope } from '../../agent/durable/run-fence-scope';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { loadStepResults } from '../run-journal';
import { createStep, createWorkflow } from './index';

// On storage v2 an evented run's step messages leave out what the processor loads from storage:
// earlier steps' results and the state.

const BIG = 'x'.repeat(10_000);
const looseObject = z.looseObject({});

function makeWorkflow(storageVersion: 1 | 2) {
  const big = createStep({
    id: 'big',
    inputSchema: looseObject,
    outputSchema: looseObject,
    execute: async ({ setState }) => {
      await setState({ log: [BIG] });
      return { big: BIG };
    },
  });
  const arm = (id: string) =>
    createStep({
      id,
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ setState }) => {
        await setState({ [id]: true });
        return { [id]: true };
      },
    });
  const last = createStep({
    id: 'last',
    inputSchema: looseObject,
    outputSchema: looseObject,
    execute: async ({ getState, getStepResultAsync }) => ({
      state: await getState(),
      big: ((await getStepResultAsync('big')) as { big: string }).big.length,
    }),
  });
  return createWorkflow({
    id: `messages-v${storageVersion}`,
    inputSchema: looseObject,
    outputSchema: looseObject,
    stateSchema: looseObject,
    options: { storageVersion },
  })
    .then(big)
    .parallel([arm('left'), arm('right')])
    .then(last)
    .commit();
}

async function run(storageVersion: 1 | 2) {
  return runWorkflow(makeWorkflow(storageVersion));
}

async function runWorkflow(workflow: { createRun: () => Promise<any> }, storage = new MockStore()) {
  const pubsub = new EventEmitterPubSub();
  const messages: { type: string; bytes: number; data: string }[] = [];
  const publish = pubsub.publish.bind(pubsub);
  pubsub.publish = async (topic, event) => {
    if (topic === 'workflows') {
      const data = JSON.stringify(event.data);
      messages.push({ type: event.type, bytes: data.length, data });
    }
    return publish(topic, event);
  };
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow as any }, pubsub });
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    const result = await run.start({ inputData: {} });
    // A v2 result's `steps` is a loader; these tests check the steps it loads.
    return { result: { ...result, steps: await loadStepResults(result.steps) }, run, messages };
  } finally {
    await mastra.stopWorkers();
  }
}

describe('evented step messages on storage v2', () => {
  it('leave out earlier step results and the state, which the steps still see', async () => {
    const v1 = await run(1);
    const v2 = await run(2);

    const expected = { state: { log: [BIG], left: true, right: true }, big: BIG.length };
    expect(v1.result.status).toBe('success');
    expect(v2.result.status).toBe('success');
    expect((v1.result as any).result).toEqual(expected);
    expect((v2.result as any).result).toEqual(expected);

    // Step messages carry no step results, and the state only as a patch.
    const isStep = (m: { type: string }) => m.type === 'workflow.step.run' || m.type === 'workflow.step.end';
    for (const message of v2.messages.filter(isStep)) {
      const data = JSON.parse(message.data);
      expect(data).not.toHaveProperty('stepResults');
      expect(data).not.toHaveProperty('state');
      expect(data.prevResult ?? {}).not.toHaveProperty('__state');
    }

    // `last` starts after the parallel join: on v1 its message still carries `big`'s result and the state.
    const lastRun = (messages: { type: string; data: string }[]) =>
      messages.find(m => m.type === 'workflow.step.run' && JSON.parse(m.data).executionPath[0] === 2)!;
    expect(lastRun(v1.messages).data).toContain(BIG);
    expect(lastRun(v2.messages).data).not.toContain(BIG);

    const bytes = (messages: { bytes: number }[]) => messages.reduce((sum, m) => sum + m.bytes, 0);
    expect(bytes(v2.messages)).toBeLessThan(bytes(v1.messages) / 2);
  });

  // A step's write returns only that step on v2; the dispatch that wrote it still hands every
  // step result on: to shouldPersistSnapshot, and to the end of a run deleted before its
  // workflow.end is dispatched (which then has no stored run to fill in from).
  it.each([1, 2] as const)('keep every step result in the dispatch that writes one (v%i)', async storageVersion => {
    const seen: Record<string, string[]> = {};
    const shouldPersistSnapshot = ({
      stepResults,
      workflowStatus,
    }: {
      stepResults: object;
      workflowStatus: string;
    }) => {
      seen[workflowStatus] = Object.keys(stepResults).filter(id => !id.startsWith('__'));
      return workflowStatus !== 'success';
    };
    const first = createStep({
      id: 'first',
      inputSchema: looseObject,
      outputSchema: z.array(z.number()),
      execute: async () => [1, 2],
    });
    const second = createStep({
      id: 'second',
      inputSchema: z.array(z.number()),
      outputSchema: looseObject,
      execute: async () => ({ done: true }),
    });
    const ended = await runWorkflow(
      createWorkflow({
        id: `ended-v${storageVersion}`,
        inputSchema: looseObject,
        outputSchema: looseObject,
        options: { storageVersion, shouldPersistSnapshot },
      })
        .then(first)
        .then(second)
        .commit(),
    );
    expect(ended.result.status).toBe('success');
    expect(Object.keys(ended.result.steps)).toEqual(['input', 'first', 'second']);
    expect(seen.success).toEqual(['input', 'first', 'second']);

    const suspends = createStep({
      id: 'suspends',
      inputSchema: z.number(),
      outputSchema: z.number(),
      execute: async ({ inputData, suspend }) => suspend({ inputData }),
    });
    const suspended = await runWorkflow(
      createWorkflow({
        id: `suspended-v${storageVersion}`,
        inputSchema: looseObject,
        outputSchema: looseObject,
        options: { storageVersion, shouldPersistSnapshot },
      })
        .then(first)
        .foreach(suspends)
        .commit(),
    );
    expect(suspended.result.status).toBe('suspended');
    expect(seen.suspended).toEqual(['input', 'first', 'suspends']);
  });

  // Steps of a v2 run load earlier results and the state from the stored run, so it is stored
  // while it runs whatever its workflow's shouldPersistSnapshot says about pending and running.
  it.each([1, 2] as const)('run workflows that decline pending and running snapshots (v%i)', async storageVersion => {
    const options = {
      storageVersion,
      shouldPersistSnapshot: ({ workflowStatus }: { workflowStatus: string }) =>
        workflowStatus !== 'pending' && workflowStatus !== 'running',
    };
    const sets = createStep({
      id: 'sets',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ setState }) => {
        await setState({ log: ['sets'] });
        return { value: 1 };
      },
    });
    const reads = createStep({
      id: 'reads',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ getState, getStepResultAsync }) => ({
        state: await getState(),
        sets: await getStepResultAsync('sets'),
      }),
    });
    const flow = (id: string) =>
      createWorkflow({ id, inputSchema: looseObject, outputSchema: looseObject, stateSchema: looseObject, options })
        .then(sets)
        .then(reads);
    const expected = { state: { log: ['sets'] }, sets: { value: 1 } };

    const flat = await runWorkflow(flow(`declines-v${storageVersion}`).commit());
    expect(flat.result.status).toBe('success');
    expect(flat.result.result).toEqual(expected);

    const nested = await runWorkflow(
      createWorkflow({
        id: `declines-outer-v${storageVersion}`,
        inputSchema: looseObject,
        outputSchema: looseObject,
        stateSchema: looseObject,
        options,
      })
        .then(flow(`declines-inner-v${storageVersion}`).commit())
        .commit(),
    );
    expect(nested.result.status).toBe('success');
    expect(nested.result.result).toEqual(expected);
  });

  // A loop's next iteration takes the body's iteration count from the stored run on v2.
  it.each([1, 2] as const)('count loop iterations (v%i)', async storageVersion => {
    const counts: number[] = [];
    const body = createStep({
      id: 'body',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async () => ({}),
    });
    const workflow = createWorkflow({
      id: `loop-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion },
    })
      .dountil(body, async ({ iterationCount }) => {
        counts.push(iterationCount);
        return iterationCount >= 3 || counts.length >= 5;
      })
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(counts).toEqual([1, 2, 3]);
  });

  // A nested run's messages leave out its parent's step results and the nested step's input on v2:
  // the parent's dispatches load them, and the nested run's start stores the input as the step's payload.
  it.each([1, 2] as const)("leave a nested run's parent's results out of its messages (v%i)", async storageVersion => {
    const big = createStep({
      id: 'big',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async () => ({ big: BIG }),
    });
    const flag = (id: string) =>
      createStep({
        id,
        inputSchema: looseObject,
        outputSchema: looseObject,
        execute: async ({ setState }) => {
          await setState({ [id]: true });
          return { [id]: true };
        },
      });
    const inner = createWorkflow({
      id: `inner-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      stateSchema: looseObject,
      options: { storageVersion },
    })
      .then(flag('a'))
      .then(flag('b'))
      .commit();
    const last = createStep({
      id: 'last',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ inputData, getState }) => ({ inner: inputData, state: await getState() }),
    });
    const workflow = createWorkflow({
      id: `nested-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      stateSchema: looseObject,
      options: { storageVersion },
    })
      .then(big)
      .then(inner)
      .then(last)
      .commit();

    const { result, messages } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ inner: { b: true }, state: { a: true, b: true } });
    expect(result.steps[inner.id].payload).toEqual({ big: BIG });

    if (storageVersion === 2) {
      const innerSteps = messages
        .map(m => ({ type: m.type, data: JSON.parse(m.data) }))
        .filter(m => m.type.startsWith('workflow.step.') && m.data.parentWorkflow?.workflowId === workflow.id);
      expect(innerSteps.length).toBeGreaterThan(0);
      for (const { data } of innerSteps) {
        expect(JSON.stringify(data.parentWorkflow)).not.toContain(BIG);
      }
    }
  });

  // A loop hands each iteration's nested run back without its parent's step results on v2: it loads them.
  it.each([1, 2] as const)('loop over a nested workflow (v%i)', async storageVersion => {
    const inc = createStep({
      id: 'inc',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ inputData }) => ({ n: ((inputData as { n?: number }).n ?? 0) + 1 }),
    });
    const inner = createWorkflow({
      id: `loop-body-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion },
    })
      .then(inc)
      .commit();
    const counts: number[] = [];
    const workflow = createWorkflow({
      id: `nested-loop-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion },
    })
      .dountil(inner, async ({ inputData, iterationCount }) => {
        counts.push(iterationCount);
        return (inputData as { n: number }).n >= 3 || counts.length >= 5;
      })
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ n: 3 });
    expect(counts).toEqual([1, 2, 3]);
    expect(result.steps[inner.id].payload).toEqual({ n: 2 });
  });

  // Each iteration's hand-back takes the nested step's payload from the stored foreach result on v2.
  it.each([1, 2] as const)('run a foreach over a nested workflow (v%i)', async storageVersion => {
    const inc = createStep({
      id: 'inc',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ inputData }) => ({ n: (inputData as { n: number }).n + 1 }),
    });
    const inner = createWorkflow({
      id: `foreach-body-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion },
    })
      .then(inc)
      .commit();
    const items = [{ n: 1 }, { n: 10 }, { n: 100 }];
    const list = createStep({
      id: 'list',
      inputSchema: looseObject,
      outputSchema: z.array(looseObject),
      execute: async () => items,
    });
    const workflow = createWorkflow({
      id: `nested-foreach-v${storageVersion}`,
      inputSchema: looseObject,
      outputSchema: z.array(looseObject),
      options: { storageVersion },
    })
      .then(list)
      .foreach(inner, { concurrency: 2 })
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(result.result).toEqual([{ n: 2 }, { n: 11 }, { n: 101 }]);
    expect(result.steps[inner.id].payload).toEqual(items);
  });

  // A step message carries its sender's occurrence stamp of its own step, for the step guards
  // (COR-1666). Foreach items carry none: they are not guarded, and the stamp would land on the
  // aggregate record that a successor's start retires.
  it('send the occurrence stamp on step messages, and none on foreach items', async () => {
    const step = (id: string) =>
      createStep({ id, inputSchema: z.any(), outputSchema: z.any(), execute: async () => ({ id }) });
    const workflow = createWorkflow({
      id: 'stamp-foreach-v2',
      inputSchema: looseObject,
      outputSchema: z.any(),
      options: { storageVersion: 2 },
    })
      .then(
        createStep({
          id: 'list',
          inputSchema: looseObject,
          outputSchema: z.array(looseObject),
          execute: async () => [{}, {}],
        }),
      )
      .foreach(step('each'))
      .then(step('after'))
      .commit();

    const { result, messages } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    const stepMessagesAt = (index: number) =>
      messages
        .filter(m => m.type === 'workflow.step.run' || m.type === 'workflow.step.end')
        .map(m => JSON.parse(m.data))
        .filter(data => data.executionPath[0] === index);
    for (const index of [0, 2]) {
      expect(stepMessagesAt(index).length).toBeGreaterThan(0);
      for (const data of stepMessagesAt(index)) expect(data).toHaveProperty('sentStartedBy');
    }
    expect(stepMessagesAt(1).length).toBeGreaterThan(0);
    for (const data of stepMessagesAt(1)) expect(data).not.toHaveProperty('sentStartedBy');
  });

  // A branch's write returns only its own result on v2, so it loads its siblings' as of its write:
  // of two branches that both wrote before either loaded, only the later writer joins.
  it.each([1, 2] as const)(
    "keep parallel branches' state changes out of step results, and under later changes (v%i)",
    async storageVersion => {
      const arm = (id: string) =>
        createStep({
          id,
          inputSchema: looseObject,
          outputSchema: looseObject,
          execute: async ({ setState }) => {
            await setState({ [id]: true, last: id });
            return { [id]: true };
          },
        });
      const after = createStep({
        id: 'after',
        inputSchema: looseObject,
        outputSchema: looseObject,
        execute: async ({ setState }) => {
          await setState({ last: 'after' });
          return { after: true };
        },
      });
      const read = createStep({
        id: 'read',
        inputSchema: looseObject,
        outputSchema: looseObject,
        execute: async ({ getState, getStepResultAsync }) => ({
          state: await getState(),
          left: await getStepResultAsync('left'),
        }),
      });
      const workflow = createWorkflow({
        id: `branch-state-v${storageVersion}`,
        inputSchema: looseObject,
        outputSchema: looseObject,
        stateSchema: looseObject,
        options: { storageVersion },
      })
        .parallel([arm('left'), arm('right')])
        .then(after)
        .then(read)
        .commit();

      const { result, run } = await runWorkflow(workflow);
      expect(result.status).toBe('success');
      expect(result.result).toEqual({ state: { left: true, right: true, last: 'after' }, left: { left: true } });
      const stored = await (workflow as any).getWorkflowRunById(run.runId);
      expect(JSON.stringify([result.steps, stored])).not.toContain('__stateDelta');
    },
  );

  it("skip a nested workflow's pruneSnapshot on v2, so its later steps read whole results", async () => {
    // As on the default engine: a v2 run's steps load earlier results from storage, so a pruned
    // stored result would change what they read.
    const pruned: string[] = [];
    const a = createStep({
      id: 'a',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async () => ({ keep: 1, heavy: BIG }),
    });
    const b = createStep({
      id: 'b',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ getStepResultAsync }) => ({ fromA: await getStepResultAsync('a') }),
    });
    const inner = createWorkflow({
      id: 'prune-inner',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: {
        pruneSnapshot: ({ snapshot, workflowStatus }) => {
          pruned.push(workflowStatus);
          return { ...snapshot, context: {} };
        },
      },
    })
      .then(a)
      .then(b)
      .commit();
    const workflow = createWorkflow({
      id: 'prune-outer',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .then(inner)
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ fromA: { keep: 1, heavy: BIG } });
    expect(pruned).toEqual([]);
  });

  it("doesn't let an execution that lost its run during the finish prune continue the parent", async () => {
    // The ownership fence is checked before the finish prune, which awaits storage and the user
    // hook; an execution taken over in that window has its checkpoint rejected by the store, but
    // the parent handoff is a publish nothing fences. The end handler must re-check ownership
    // after the prune, so a superseded nested execution can't drive its parent with stale state.
    const workflowsStore = async (storage: MockStore) => (await storage.getStore('workflows'))!;
    let innerFence: { runId: string; generation: number; ownerId: string } | undefined;
    const storage = new MockStore();
    const store = await workflowsStore(storage);

    const claiming = createStep({
      id: 'claiming',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ runId }) => {
        // The inner execution holds the run's claim, as a durable-agent-driven run would.
        const claim = await store.claimRunOwnership({ runId, ownerId: 'owner-a', leaseMs: 60_000 });
        if (!claim.acquired) throw new Error('claim failed');
        innerFence = { runId, generation: claim.record.generation, ownerId: claim.record.ownerId };
        return { done: true };
      },
    });
    const inner = createWorkflow({
      id: 'fenced-inner',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2, pruneSnapshot: ({ snapshot }) => snapshot },
    })
      .then(claiming)
      .commit();
    const outer = createWorkflow({
      id: 'fenced-outer',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .then(inner)
      .commit();

    // Hold the finish prune's checkpoint write (the pending write has a non-terminal status).
    let enteredPrune!: () => void;
    const pruneEntered = new Promise<void>(resolve => (enteredPrune = resolve));
    let releasePrune!: () => void;
    const pruneGate = new Promise<void>(resolve => (releasePrune = resolve));
    const realWrite = store.writeWorkflowRunCheckpoint.bind(store);
    vi.spyOn(store, 'writeWorkflowRunCheckpoint').mockImplementation(async args => {
      if (args.runId === innerFence?.runId && (args.header as any)?.status === 'success') {
        enteredPrune();
        await pruneGate;
      }
      return realWrite(args);
    });

    const pubsub = new EventEmitterPubSub();
    const mastra = new Mastra({
      logger: false,
      storage,
      workflows: { wf: outer as any },
      pubsub,
    });
    await mastra.startWorkers();
    try {
      const scope = {
        fenceFor: (_store: object, runId?: string) => (runId === innerFence?.runId ? innerFence : undefined),
      };
      const run = await outer.createRun();
      const started = runInRunFenceScope(scope, () => run.start({ inputData: {} })).then(
        result => ({ type: 'resolved' as const, status: result.status }),
        () => ({ type: 'rejected' as const }),
      );

      await pruneEntered;
      // Another execution takes the run over while the prune holds the write.
      const takeover = await store.claimRunOwnership({
        runId: innerFence!.runId,
        ownerId: 'intruder',
        leaseMs: 60_000,
        force: true,
      });
      expect(takeover.acquired).toBe(true);
      releasePrune();

      const outcome = await Promise.race([
        started,
        new Promise<{ type: 'pending' }>(resolve => setTimeout(() => resolve({ type: 'pending' }), 400)),
      ]);
      // The superseded execution must not complete the parent with its stale result.
      expect(outcome).not.toEqual({ type: 'resolved', status: 'success' });
      const parent = await storage.stores.workflows!.loadWorkflowSnapshot({
        workflowName: 'fenced-outer',
        runId: run.runId,
        storageVersion: 2,
      });
      expect(parent?.context['fenced-inner']?.status).not.toBe('success');
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('stores a bailed step as completed, so the finish prune sees its result', async () => {
    // A bail ends the run directly instead of publishing workflow.step.end, which is what
    // persists a leaf's result on v2. Without its own write, the stored leaf stays 'running'
    // under a success run, and the finish prune (which reloads from storage) gets no output.
    const hookSaw: any[] = [];
    const bailing = createStep({
      id: 'bailing',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ bail }) => bail({ answer: 42 }),
    });
    const workflow = createWorkflow({
      id: 'bail-v2',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: {
        storageVersion: 2,
        pruneSnapshot: ({ snapshot }) => {
          hookSaw.push(snapshot.context.bailing);
          return snapshot;
        },
      },
    })
      .then(bailing)
      .commit();

    const storage = new MockStore();
    const { result, run } = await runWorkflow(workflow, storage);
    expect(result.status).toBe('success');
    expect((result as any).result).toEqual({ answer: 42 });

    const stored = (await storage.stores.workflows!.loadWorkflowSnapshot({
      workflowName: 'bail-v2',
      runId: run.runId,
      storageVersion: 2,
    }))!;
    expect(stored.context.bailing).toMatchObject({ status: 'success', output: { answer: 42 } });
    expect(hookSaw[0]).toMatchObject({ status: 'success', output: { answer: 42 } });
  });

  it('gives overlapping finish deliveries the same unpruned input, and stores one pruned run', async () => {
    // Two concurrent deliveries of the same workflow.end can both load the run before either
    // writes the pruned copy, so both invoke the hook. That's the at-least-once reality the hook
    // contract allows; what must hold is that no invocation ever reads a pruned run (the marker
    // closes the sequential path), and the store ends single-pruned whichever write lands last.
    const hookInputs: any[] = [];
    const big = createStep({
      id: 'big',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async () => ({ data: BIG }),
    });
    const workflow = createWorkflow({
      id: 'overlap-v2',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: {
        storageVersion: 2,
        pruneSnapshot: ({ snapshot }) => {
          hookInputs.push(snapshot.context.big!.output);
          return {
            ...snapshot,
            context: {
              ...snapshot.context,
              big: {
                ...snapshot.context.big,
                output: { preview: JSON.stringify(snapshot.context.big!.output).slice(0, 60) },
              },
            },
          };
        },
      },
    })
      .then(big)
      .commit();

    const storage = new MockStore();
    const store = (await storage.getStore('workflows'))!;
    const pubsub = new EventEmitterPubSub();
    let endEvent: any;
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      if (topic === 'workflows' && event.type === 'workflow.end') endEvent ??= event;
      return publish(topic, event);
    };
    // Hold the pruned checkpoint writes, so the duplicate delivery loads before either lands.
    let enteredWrite!: () => void;
    const writeEntered = new Promise<void>(resolve => (enteredWrite = resolve));
    let releaseWrites!: () => void;
    const writeGate = new Promise<void>(resolve => (releaseWrites = resolve));
    const realWrite = store.writeWorkflowRunCheckpoint.bind(store);
    vi.spyOn(store, 'writeWorkflowRunCheckpoint').mockImplementation(async args => {
      if ((args.header as any)?.status === 'success') {
        enteredWrite();
        await writeGate;
      }
      return realWrite(args);
    });

    const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow as any }, pubsub });
    await mastra.startWorkers();
    try {
      const run = await workflow.createRun();
      const started = run.start({ inputData: {} });
      await writeEntered;
      expect(hookInputs).toEqual([{ data: BIG }]);

      const duplicate = publish('workflows', endEvent);
      await vi.waitFor(() => expect(hookInputs.length).toBe(2));
      releaseWrites();
      await Promise.all([started, duplicate]);

      // Every invocation read the original, never another invocation's output.
      expect(hookInputs).toEqual([{ data: BIG }, { data: BIG }]);
      const stored = (await storage.stores.workflows!.loadWorkflowSnapshot({
        workflowName: 'overlap-v2',
        runId: run.runId,
        storageVersion: 2,
      }))!;
      expect((stored.context.big!.output as any).preview.startsWith('{"data"')).toBe(true);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('prunes a finished run once, even when its workflow.end is delivered again', async () => {
    // Pubsub is at-least-once. The first prune replaces the stored results with what the hook
    // returned, so a redelivered end that pruned again would hand the hook its own output.
    const pruned: string[] = [];
    const big = createStep({
      id: 'big',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async () => ({ data: BIG }),
    });
    const workflow = createWorkflow({
      id: 'prune-once',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: {
        storageVersion: 2,
        pruneSnapshot: ({ snapshot, workflowStatus }) => {
          pruned.push(workflowStatus);
          return {
            ...snapshot,
            context: {
              ...snapshot.context,
              big: {
                ...snapshot.context.big,
                // Deliberately not idempotent: pruning a pruned run previews the preview.
                output: { preview: JSON.stringify(snapshot.context.big!.output).slice(0, 60) },
              },
            },
          };
        },
      },
    })
      .then(big)
      .commit();

    const storage = new MockStore();
    const pubsub = new EventEmitterPubSub();
    const ends: { topic: string; event: any }[] = [];
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      if (topic === 'workflows' && event.type === 'workflow.end') ends.push({ topic, event });
      return publish(topic, event);
    };
    const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow as any }, pubsub });
    await mastra.startWorkers();
    try {
      const run = await workflow.createRun();
      const result = await run.start({ inputData: {} });
      expect(result.status).toBe('success');
      expect(pruned).toEqual(['success']);
      const storedBig = async () =>
        (await storage.stores.workflows!.loadWorkflowSnapshot({
          workflowName: 'prune-once',
          runId: run.runId,
          storageVersion: 2,
        }))!.context.big as { output: { preview: string } };
      const once = await storedBig();
      expect(once.output.preview.startsWith('{"data"')).toBe(true);

      // Redeliver the end event and let the worker settle.
      expect(ends.length).toBeGreaterThan(0);
      await publish(ends[0]!.topic, ends[0]!.event);
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(pruned).toEqual(['success']);
      expect(await storedBig()).toEqual(once);
    } finally {
      await mastra.stopWorkers();
    }
  });

  it('join parallel branches once when both write before either loads the other', async () => {
    let joins = 0;
    const arm = (id: string) =>
      createStep({ id, inputSchema: looseObject, outputSchema: looseObject, execute: async () => ({ [id]: true }) });
    const after = createStep({
      id: 'after',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ inputData }) => {
        joins++;
        return inputData;
      },
    });
    const workflow = createWorkflow({
      id: 'join-once',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .parallel([arm('left'), arm('right')])
      .then(after)
      .commit();

    const storage = new MockStore();
    const store = storage.stores.workflows!;
    const written = new Set<string>();
    let bothWritten!: () => void;
    const both = new Promise<void>(resolve => (bothWritten = resolve));
    const append = store.appendWorkflowRunEntries.bind(store);
    store.appendWorkflowRunEntries = async args => {
      const appended = await append(args);
      for (const [id, result] of Object.entries(args.steps)) if (result.status === 'success') written.add(id);
      if (written.has('left') && written.has('right')) bothWritten();
      return appended;
    };
    const loadSteps = store.loadWorkflowRunSteps.bind(store);
    // Hold the branches' loads of each other (the only reads bounded by a seq) until both have written.
    store.loadWorkflowRunSteps = async args => {
      if (args.upToSeq !== undefined) await both;
      return loadSteps(args);
    };

    const { result } = await runWorkflow(workflow, storage);
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ left: { left: true }, right: { right: true } });
    expect(joins).toBe(1);
  });

  it('join parallel branches once per loop iteration when both write before either loads the other', async () => {
    let joins = 0;
    // Each arm returns its own execution count, so a sibling's result from an earlier iteration
    // is visibly different from this one's.
    const runs = { left: 0, right: 0 };
    const arm = (id: 'left' | 'right') =>
      createStep({
        id,
        inputSchema: looseObject,
        outputSchema: looseObject,
        execute: async () => ({ [id]: runs[id]++ }),
      });
    const joined: Record<string, any>[] = [];
    const after = createStep({
      id: 'after',
      inputSchema: looseObject,
      outputSchema: looseObject,
      execute: async ({ inputData }) => {
        joins++;
        joined.push(inputData);
        return inputData;
      },
    });
    const body = createWorkflow({ id: 'join-body', inputSchema: looseObject, outputSchema: looseObject })
      .parallel([arm('left'), arm('right')])
      .then(after)
      .commit();
    const workflow = createWorkflow({
      id: 'join-loop',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .dowhile(body, async ({ iterationCount }) => iterationCount < 3)
      .commit();

    const storage = new MockStore();
    const store = storage.stores.workflows!;
    const successes = { left: 0, right: 0 };
    let waiting: (() => void)[] = [];
    const append = store.appendWorkflowRunEntries.bind(store);
    store.appendWorkflowRunEntries = async args => {
      const appended = await append(args);
      for (const [id, result] of Object.entries(args.steps)) {
        if ((id === 'left' || id === 'right') && result.status === 'success') successes[id]++;
      }
      if (successes.left === successes.right) {
        const ready = waiting;
        waiting = [];
        for (const resolve of ready) resolve();
      }
      return appended;
    };
    const loadSteps = store.loadWorkflowRunSteps.bind(store);
    // In every iteration, hold the branches' loads of each other until both have written.
    store.loadWorkflowRunSteps = async args => {
      if (args.upToSeq !== undefined && successes.left !== successes.right) {
        await new Promise<void>(resolve => waiting.push(resolve));
      }
      return loadSteps(args);
    };

    const { result } = await runWorkflow(workflow, storage);
    expect(result.status).toBe('success');
    expect(successes).toEqual({ left: 3, right: 3 });
    expect(joins).toBe(3);
    // Iterations run one after another, so the nth call of each arm belongs to iteration n.
    // A branch reused from the previous iteration would show up as a mismatch here.
    expect(joined).toEqual([
      { left: { left: 0 }, right: { right: 0 } },
      { left: { left: 1 }, right: { right: 1 } },
      { left: { left: 2 }, right: { right: 2 } },
    ]);
  });
});

describe('evented step code on storage v2', () => {
  it('makes sync getStepResult throw inside v2 steps', async () => {
    const workflow = createWorkflow({
      id: 'sync-read',
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .then(createStep({ id: 'a', inputSchema: looseObject, outputSchema: looseObject, execute: async () => ({}) }))
      .then(
        createStep({
          id: 'b',
          inputSchema: looseObject,
          outputSchema: looseObject,
          execute: async ({ getStepResult }) => getStepResult('a'),
        }),
      )
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('failed');
    expect(result.error.message).toMatch(/Use `await getStepResultAsync\("a"\)` instead/);
  });

  it('makes reading state throw inside v2 steps and conditions, but not spreading their params', async () => {
    let conditionError: unknown;
    const workflow = createWorkflow({
      id: 'state-read',
      inputSchema: looseObject,
      outputSchema: z.any(),
      stateSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .then(
        createStep({
          id: 'spreads',
          inputSchema: looseObject,
          outputSchema: z.any(),
          execute: async params => ({ spreadHasState: 'state' in { ...params } }),
        }),
      )
      .branch([
        [
          async (params: { state: unknown }) => {
            try {
              return !!params.state;
            } catch (error) {
              conditionError = error;
              return false;
            }
          },
          createStep({ id: 'never', inputSchema: z.any(), outputSchema: z.any(), execute: async () => ({}) }),
        ],
        [
          async () => true,
          createStep({
            id: 'reads',
            inputSchema: z.any(),
            outputSchema: z.any(),
            execute: async params => params.state,
          }),
        ],
      ])
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.steps.spreads).toMatchObject({ status: 'success', output: { spreadHasState: false } });
    expect((conditionError as Error).message).toMatch(/Use `await getState\(\)` instead/);
    expect(result.status).toBe('failed');
    expect(result.error.message).toMatch(/Use `await getState\(\)` instead/);
  });

  it('keeps sync getStepResult and state in v1 steps', async () => {
    const workflow = createWorkflow({
      id: 'sync-read-v1',
      inputSchema: looseObject,
      outputSchema: z.any(),
      stateSchema: looseObject,
      options: { storageVersion: 1 },
    })
      .then(
        createStep({
          id: 'a',
          inputSchema: looseObject,
          outputSchema: looseObject,
          execute: async ({ setState }) => {
            await setState({ a: 1 });
            return { a: true };
          },
        }),
      )
      .then(
        createStep({
          id: 'b',
          inputSchema: looseObject,
          outputSchema: z.any(),
          execute: async ({ getStepResult, state }) => ({ a: getStepResult('a'), state }),
        }),
      )
      .commit();

    const { result } = await runWorkflow(workflow);
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ a: { a: true }, state: { a: 1 } });
  });
});

/**
 * Models a real broker: events are JSON round-tripped, unless `serialize` is false (the in-process
 * pubsub, which hands the published object on). Records what crossed the workflow topics.
 */
class SerializingPubSub extends EventEmitterPubSub {
  sent: { topic: string; event: any }[] = [];
  /** Changes what a sender published, as an older sender would have published it. */
  rewrite?: (topic: string, event: any) => any;
  constructor(private readonly serialize = true) {
    super();
  }
  async publish(topic: string, event: any) {
    const published = this.rewrite?.(topic, event) ?? event;
    const copy = this.serialize ? JSON.parse(JSON.stringify(published)) : published;
    if (topic === 'workflows' || topic === 'workflows-finish') this.sent.push({ topic, event: copy });
    return super.publish(topic, copy);
  }
}

async function withWorkers<T>(
  workflow: any,
  test: (pubsub: SerializingPubSub, storage: MockStore) => Promise<T>,
  { serialize = true }: { serialize?: boolean } = {},
) {
  const pubsub = new SerializingPubSub(serialize);
  const storage = new MockStore();
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub });
  await mastra.startWorkers();
  try {
    return await test(pubsub, storage);
  } finally {
    await mastra.stopWorkers();
  }
}

const anyStep = (id: string, execute: (params: any) => Promise<any>, retries?: number) =>
  createStep({ id, inputSchema: z.any(), outputSchema: z.any(), execute, retries });

describe('evented event sizes on storage v2 (COR-1716)', () => {
  it("send step runs without their predecessor's input, and store and return the same results", async () => {
    let flakyAttempts = 0;
    const inner = createWorkflow({ id: 'payload-inner', inputSchema: z.any(), outputSchema: z.any() })
      .then(anyStep('innerA', async ({ inputData }) => ({ ...inputData, innerA: true })))
      .then(anyStep('innerB', async ({ inputData }) => ({ ...inputData, innerB: true })))
      .commit();
    const workflow = createWorkflow({
      id: 'payload-v2',
      inputSchema: z.any(),
      outputSchema: z.any(),
      options: { storageVersion: 2 },
    })
      .then(anyStep('big', async () => ({ big: BIG })))
      .then(inner)
      .then(
        anyStep(
          'flaky',
          async ({ inputData }) => {
            if (flakyAttempts++ === 0) throw new Error('flaky');
            return inputData;
          },
          1,
        ),
      )
      .then(
        anyStep('waits', async ({ inputData, resumeData, suspend }) =>
          resumeData ? { ...inputData, resumed: true } : suspend({}),
        ),
      )
      .then(anyStep('list', async ({ inputData }) => [inputData, inputData]))
      // Ends the run from a step run past the last entry, which stores the workflow output.
      .foreach(anyStep('item', async ({ inputData }) => Object.keys(inputData).length))
      .commit();

    await withWorkers(workflow, async (pubsub, storage) => {
      const run = await workflow.createRun();
      expect((await run.start({ inputData: { x: 1 } })).status).toBe('suspended');
      const result = await run.resume({ step: 'waits', resumeData: {} });
      expect(result.status).toBe('success');
      expect((result as any).result).toEqual([4, 4]);

      const inners = { big: BIG, innerA: true, innerB: true };
      const resumed = { ...inners, resumed: true };
      const steps = await loadStepResults(result.steps);
      expect(steps.big).toMatchObject({ payload: { x: 1 }, output: { big: BIG } });
      expect(steps[inner.id]).toMatchObject({ payload: { big: BIG }, output: inners });
      expect(steps.flaky).toMatchObject({ payload: inners, output: inners });
      expect(steps.waits).toMatchObject({ payload: inners, output: resumed });
      expect(steps.list).toMatchObject({ payload: resumed, output: [resumed, resumed] });
      expect(steps.item).toMatchObject({ payload: [resumed, resumed], output: [4, 4] });
      const stored = await storage.stores.workflows!.loadWorkflowSnapshot({
        workflowName: workflow.id,
        runId: run.runId,
        storageVersion: 2,
      });
      expect(stored?.result).toEqual([4, 4]);

      const withInput = pubsub.sent.filter(
        ({ topic, event }) =>
          topic === 'workflows' && event.type === 'workflow.step.run' && 'payload' in (event.data.prevResult ?? {}),
      );
      expect(withInput.map(({ event }) => event.data.executionPath)).toEqual([[6]]);
    });
  });

  it("send a step's setState() values only from parallel branches, which still merge them", async () => {
    const sets = (id: string, value: unknown) =>
      anyStep(id, async ({ setState }) => {
        await setState({ [id]: value });
        return {};
      });
    const workflow = createWorkflow({
      id: 'delta-v2',
      inputSchema: z.any(),
      outputSchema: z.any(),
      stateSchema: looseObject,
      options: { storageVersion: 2 },
    })
      .then(sets('log', BIG))
      .parallel([sets('left', true), sets('right', true)])
      .then(anyStep('reads', async ({ getState }) => getState()))
      .commit();

    await withWorkers(workflow, async pubsub => {
      const run = await workflow.createRun();
      const result = await run.start({ inputData: {}, outputOptions: { includeState: true } });
      const state = { log: BIG, left: true, right: true };
      expect((result as any).result).toEqual(state);
      expect((result as any).state).toEqual(state);

      const withDelta = pubsub.sent.filter(
        ({ topic, event }) =>
          topic === 'workflows' &&
          event.type === 'workflow.step.end' &&
          '__stateDelta' in (event.data.prevResult ?? {}),
      );
      expect(withDelta.map(({ event }) => event.data.executionPath).sort()).toEqual([
        [1, 0],
        [1, 1],
      ]);
    });
  });

  // The in-process pubsub hands on the end's own `workflow: undefined` key, which must not reach
  // the processor as the resolved workflow.
  it.each([
    { publishNestedFinish: false, serialize: true },
    { publishNestedFinish: undefined, serialize: true },
    { publishNestedFinish: false, serialize: false },
    { publishNestedFinish: undefined, serialize: false },
  ])(
    "publish a nested run's finish unless its workflow sets publishNestedFinish: $publishNestedFinish (serialized: $serialize)",
    async ({ publishNestedFinish, serialize }) => {
      const inner = createWorkflow({
        id: 'approval-inner',
        inputSchema: z.any(),
        outputSchema: z.any(),
        options: { publishNestedFinish },
      })
        .then(
          anyStep('approve', async ({ resumeData, suspend }) => {
            if (!resumeData) return suspend({});
            if (!resumeData.approved) throw new Error('rejected');
            return { approved: true };
          }),
        )
        .commit();
      const workflow = createWorkflow({
        id: 'approval-outer',
        inputSchema: z.any(),
        outputSchema: z.any(),
        options: { storageVersion: 2 },
      })
        .then(inner)
        .commit();

      await withWorkers(
        workflow,
        async pubsub => {
          for (const approved of [true, false]) {
            pubsub.sent = [];
            const run = await workflow.createRun();
            expect((await run.start({ inputData: {} })).status).toBe('suspended');
            const result = await run.resume({ step: [inner.id, 'approve'], resumeData: { approved } });
            expect(result.status).toBe(approved ? 'success' : 'failed');
            if (approved) expect((result as any).result).toEqual({ approved: true });

            const nestedRunIds = new Set(
              pubsub.sent
                .filter(({ event }) => event.data?.workflowId === inner.id)
                .map(({ event }) => event.data.runId),
            );
            expect(nestedRunIds.size).toBe(1);
            const finishes = pubsub.sent.filter(({ topic }) => topic === 'workflows-finish');
            const nestedFinishes = finishes.filter(({ event }) => nestedRunIds.has(event.runId));
            expect(nestedFinishes.length > 0).toBe(publishNestedFinish !== false);
            expect(finishes.map(({ event }) => `${event.runId}:${event.type}`)).toContain(
              `${run.runId}:${approved ? 'workflow.end' : 'workflow.fail'}`,
            );
          }
        },
        { serialize },
      );
    },
  );
});

// #30236: a nested run's workflow.end carried its whole state twice (`state` and
// `stepResults.__state`); for a durable agent that is the transcript, once per model step. On v2
// it now carries the state once, as a patch on the nested run's stored state.
describe('evented nested run state on storage v2 (#30236)', () => {
  /** A nested workflow that adds `key` to the state it was started with. */
  const child = (id: string, key: string) =>
    createWorkflow({ id, inputSchema: z.any(), outputSchema: z.any(), stateSchema: looseObject })
      .then(
        anyStep(`${id}-sets`, async ({ inputData, getState, setState }) => {
          await setState({ ...(await getState()), [key]: `${key}:${BIG}` });
          return inputData;
        }),
      )
      .commit();
  const reads = anyStep('reads', async ({ getState }) => getState());
  const parent = (storageVersion: 1 | 2) =>
    createWorkflow({
      id: 'nested-state',
      inputSchema: z.any(),
      outputSchema: z.any(),
      stateSchema: looseObject,
      options: { storageVersion },
    });

  const shapes: Record<string, { input: unknown; build: (storageVersion: 1 | 2) => any }> = {
    'a nested step': {
      input: {},
      build: v => parent(v).then(child('child', 'a')).then(reads).commit(),
    },
    'a dountil over a nested workflow': {
      input: { n: 0 },
      build: v =>
        parent(v)
          .dountil(
            createWorkflow({ id: 'child', inputSchema: z.any(), outputSchema: z.any(), stateSchema: looseObject })
              .then(
                anyStep('counts', async ({ inputData, getState, setState }) => {
                  await setState({ ...(await getState()), [`n${inputData.n}`]: BIG });
                  return { n: inputData.n + 1 };
                }),
              )
              .commit(),
            async ({ inputData }) => inputData.n >= 3,
          )
          .then(reads)
          .commit(),
    },
    'a parallel with two nested arms': {
      input: {},
      build: v =>
        parent(v)
          .parallel([child('left', 'left'), child('right', 'right')])
          .then(reads)
          .commit(),
    },
    'a foreach over a nested workflow, two at a time': {
      input: {},
      build: v =>
        parent(v)
          .then(anyStep('items', async () => [1, 2, 3]))
          .foreach(child('item', 'item'), { concurrency: 2 })
          .then(reads)
          .commit(),
    },
    'a nested workflow two levels deep': {
      input: {},
      build: v =>
        parent(v)
          .then(
            createWorkflow({ id: 'middle', inputSchema: z.any(), outputSchema: z.any(), stateSchema: looseObject })
              .then(child('child', 'deep'))
              .commit(),
          )
          .then(reads)
          .commit(),
    },
    'a nested run that bails': {
      input: {},
      build: v =>
        parent(v)
          .then(
            createWorkflow({ id: 'child', inputSchema: z.any(), outputSchema: z.any(), stateSchema: looseObject })
              .then(
                anyStep('bails', async ({ getState, setState, bail }) => {
                  await setState({ ...(await getState()), bailed: BIG });
                  return bail({ early: true });
                }),
              )
              .then(anyStep('skipped', async () => ({ skipped: true })))
              .commit(),
          )
          .then(reads)
          .commit(),
    },
  };

  async function runShape(name: string, storageVersion: 1 | 2, serialize: boolean) {
    const shape = shapes[name]!;
    const workflow = shape.build(storageVersion);
    return withWorkers(
      workflow,
      async pubsub => {
        const run = await workflow.createRun();
        const result = await run.start({
          inputData: shape.input,
          initialState: { root: true },
          outputOptions: { includeState: true },
        });
        const ends = pubsub.sent.filter(({ topic, event }) => topic === 'workflows' && event.type === 'workflow.end');
        return { result, ends: ends.map(({ event }) => event.data) };
      },
      { serialize },
    );
  }

  describe.each([true, false])('serialized: %s', serialize => {
    it.each(Object.keys(shapes))('%s: hands back the same state as v1', async name => {
      const v1 = await runShape(name, 1, serialize);
      const v2 = await runShape(name, 2, serialize);

      expect(v2.result.status).toBe('success');
      expect(v2.result.result).toEqual(v1.result.result);
      expect(v2.result.state).toEqual(v1.result.state);
      expect(v2.result.state).toMatchObject({ root: true });

      const nested = v2.ends.filter(data => data.parentWorkflow);
      expect(nested.length).toBeGreaterThan(0);
      for (const data of nested) {
        expect(data).not.toHaveProperty('state');
        expect(data.stepResults ?? {}).not.toHaveProperty('__state');
        expect(data.prevResult ?? {}).not.toHaveProperty('__state');
      }
      // Callers read the root end as published.
      const [root] = v2.ends.filter(data => !data.parentWorkflow);
      expect(root.state).toEqual(v2.result.state);
      expect(root.stepResults.__state).toEqual(v2.result.state);
    });
  });

  // A worker on an older release sends the nested end with its whole state.
  it("takes the whole state of an older sender's nested end", async () => {
    const workflow = shapes['a nested step']!.build(2);
    const sent = { root: true, a: `a:${BIG}`, sender: 'old' };
    await withWorkers(workflow, async pubsub => {
      pubsub.rewrite = (topic, event) =>
        topic === 'workflows' && event.type === 'workflow.end' && event.data.parentWorkflow
          ? {
              ...event,
              data: { ...event.data, state: sent, stepResults: { ...event.data.stepResults, __state: sent } },
            }
          : undefined;
      const run = await workflow.createRun();
      const result = await run.start({
        inputData: {},
        initialState: { root: true },
        outputOptions: { includeState: true },
      });
      expect(result.status).toBe('success');
      expect((result as any).result).toEqual(sent);
      expect((result as any).state).toEqual(sent);
    });
  });
});

describe('evented run results on storage v2', () => {
  it.each([1, 2] as const)('give the result and onFinish the same steps as the default engine (v%i)', async v => {
    let finished: unknown;
    const workflow = createWorkflow({
      id: `result-steps-v${v}`,
      inputSchema: looseObject,
      outputSchema: looseObject,
      options: { storageVersion: v, onFinish: ({ steps }) => void (finished = steps) },
    })
      .then(
        createStep({ id: 'a', inputSchema: looseObject, outputSchema: looseObject, execute: async () => ({ a: BIG }) }),
      )
      .commit();

    const storage = new MockStore();
    const loadSteps = vi.spyOn(storage.stores.workflows!, 'loadWorkflowRunSteps');
    const mastra = new Mastra({
      logger: false,
      storage,
      workflows: { wf: workflow },
      pubsub: new EventEmitterPubSub(),
    });
    await mastra.startWorkers();
    try {
      const result = await (await workflow.createRun()).start({ inputData: {} });
      // A v2 result's steps is a loader, a v1 result's a record.
      expect(typeof result.steps).toBe(v === 2 ? 'function' : 'object');
      expect(finished).toBe(result.steps);

      // The finish event carries every step result, so the loader reads none from storage.
      loadSteps.mockClear();
      expect((await loadStepResults(result.steps)).a).toMatchObject({ status: 'success', output: { a: BIG } });
      expect(loadSteps).not.toHaveBeenCalled();
    } finally {
      await mastra.stopWorkers();
    }
  });
});
