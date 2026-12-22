import { describe, expect, it, vi } from 'vitest';
import type { PubSub } from '../../../events/pubsub';
import { InMemoryDB } from '../../../storage/domains/inmemory-db';
import { WorkflowsInMemory } from '../../../storage/domains/workflows/inmemory';
import { createRunStorage } from '../../run-storage';
import type { WorkflowRunState } from '../../types';
import { hydrateEventData, runInStorageScope, scopedPubSub, scopedRunStorage } from './storage-scope';

const ok = (output: unknown) => ({ status: 'success', output, payload: {}, startedAt: 1, endedAt: 2 }) as any;

function stored(context: Record<string, any>, value: Record<string, any>): WorkflowRunState {
  return { runId: 'r', status: 'running', context, value } as WorkflowRunState;
}

function recordingPubSub() {
  const published: { topic: string; event: any }[] = [];
  const pubsub = {
    publish: vi.fn(async (topic: string, event: any) => {
      published.push({ topic, event });
    }),
  } as unknown as PubSub;
  return { pubsub: scopedPubSub(pubsub), published };
}

const stepEnd = (data: Record<string, any>) => ({ type: 'workflow.step.end', runId: 'r', data });

describe('storage scope on storage v2', () => {
  it('sends a step message without step results, and its state as a patch on the stored state', async () => {
    const { pubsub, published } = recordingPubSub();
    await runInStorageScope(2, async () => {
      hydrateEventData('workflow.step.run', { runId: 'r' }, stored({ input: {}, a: ok('big') }, { n: 1, keep: true }));
      await pubsub.publish(
        'workflows',
        stepEnd({
          runId: 'r',
          stepResults: { input: { x: 1 }, a: ok('big'), __state: { n: 1, keep: true } },
          prevResult: { ...ok('b'), __state: { n: 2, keep: true } },
          state: { n: 1, keep: true },
        }),
      );
    });

    expect(published[0]!.event.data).toEqual({
      runId: 'r',
      prevResult: ok('b'),
      statePatch: [{ op: 'set', path: ['n'], value: 2 }],
      storageVersion: 2,
    });
  });

  it("sends a nested run's parent descriptors without the parents' step results, and its input only to its start", async () => {
    const { pubsub, published } = recordingPubSub();
    const grandparent = { workflowId: 'g', runId: 'gr', executionPath: [0], stepResults: { a: ok(1) }, input: ok(2) };
    const parent = { workflowId: 'p', runId: 'pr', executionPath: [1], stepResults: { b: ok(3) }, input: ok(4) };
    const descriptor = { ...parent, parentWorkflow: grandparent };
    await runInStorageScope(2, async () => {
      await pubsub.publish('workflows', {
        type: 'workflow.start',
        runId: 'r',
        data: { runId: 'r', parentWorkflow: descriptor },
      });
      await pubsub.publish('workflows', stepEnd({ runId: 'r', parentWorkflow: descriptor, parentContext: descriptor }));
    });

    const withoutResults = { workflowId: 'p', runId: 'pr', executionPath: [1] };
    const grandparentWithoutResults = { workflowId: 'g', runId: 'gr', executionPath: [0] };
    expect(published[0]!.event.data.parentWorkflow).toEqual({
      ...withoutResults,
      input: ok(4),
      parentWorkflow: grandparentWithoutResults,
    });
    expect(published[1]!.event.data.parentWorkflow).toEqual({
      ...withoutResults,
      parentWorkflow: grandparentWithoutResults,
    });
    expect(published[1]!.event.data.parentContext).toEqual({
      ...withoutResults,
      parentWorkflow: grandparentWithoutResults,
    });
  });

  // COR-1666: the step guards compare the occurrence the sender saw on its step with the stored one.
  it("keeps the sender's occurrence stamp of the message's own step", async () => {
    const { pubsub, published } = recordingPubSub();
    const stamped = (startedBy?: string) => ({ ...ok(1), metadata: startedBy ? { startedBy } : {} });
    const stepIdOf = (data: Record<string, any>) => (data.executionPath?.[0] === 9 ? undefined : 'a');
    await runInStorageScope(
      2,
      async () => {
        hydrateEventData('workflow.step.run', { runId: 'r' }, stored({}, {}));
        const send = (data: Record<string, any>) =>
          pubsub.publish('workflows', stepEnd({ executionPath: [0], ...data }));
        await send({ runId: 'r', stepResults: { a: stamped('e1'), b: stamped('e0') }, sentStartedBy: 'old' });
        await send({ runId: 'r', stepResults: { a: stamped() } });
        await send({ runId: 'r', stepResults: { b: stamped('e0') } });
        await send({ runId: 'r', sentStartedBy: 'old' });
        await send({ runId: 'r', executionPath: [9], stepResults: { a: stamped('e1') } });
        // Another run's message (a loop's next iteration published by its child): no stored base here.
        await send({ runId: 'parent', stepResults: { a: stamped('e2') } });
      },
      undefined,
      stepIdOf,
    );

    expect(published.map(({ event }) => event.data.sentStartedBy)).toEqual([
      'e1',
      null,
      null,
      undefined,
      undefined,
      'e2',
    ]);
    expect(published.map(({ event }) => 'sentStartedBy' in event.data)).toEqual([true, true, true, false, false, true]);
  });

  it("keeps the nested step's occurrence stamp on each parent descriptor level", async () => {
    const { pubsub, published } = recordingPubSub();
    const level = (workflowId: string, stepId: string, startedBy: string, parentWorkflow?: Record<string, any>) => ({
      workflowId,
      runId: `${workflowId}-run`,
      stepId,
      executionPath: [0],
      stepResults: { [stepId]: { ...ok(1), metadata: { startedBy } } },
      ...(parentWorkflow && { parentWorkflow }),
    });
    const descriptor = level('p', 'child', 'p1', level('g', 'middle', 'g1', level('t', 'top', 't1')));
    await runInStorageScope(2, async () => {
      await pubsub.publish('workflows', {
        type: 'workflow.start',
        runId: 'r',
        data: { runId: 'r', parentWorkflow: descriptor },
      });
    });
    const trimmed = published[0]!.event.data.parentWorkflow;
    expect(trimmed).toMatchObject({
      startedBy: 'p1',
      parentWorkflow: { startedBy: 'g1', parentWorkflow: { startedBy: 't1' } },
    });

    // The nested run's later messages carry the descriptor as trimmed; fresh step results win.
    const restored = { ...trimmed, stepResults: { child: { ...ok(1), metadata: { startedBy: 'p2' } } } };
    const unstamped = { ...trimmed, stepResults: { child: ok(1) } };
    await runInStorageScope(2, async () => {
      await pubsub.publish('workflows', stepEnd({ runId: 'r', parentWorkflow: trimmed, parentContext: trimmed }));
      await pubsub.publish('workflows', stepEnd({ runId: 'r', parentContext: restored }));
      await pubsub.publish('workflows', stepEnd({ runId: 'r', parentContext: unstamped }));
    });
    expect(published[1]!.event.data.parentWorkflow).toEqual(trimmed);
    expect(published[1]!.event.data.parentContext).toEqual(trimmed);
    expect(published[2]!.event.data.parentContext).toEqual({ ...trimmed, startedBy: 'p2' });
    const { startedBy: _old, ...withoutStamp } = trimmed;
    expect(published[3]!.event.data.parentContext).toEqual(withoutStamp);
  });

  it('fills a step message in from the stored run, the message winning for the steps it carries', () => {
    const data = runInStorageScope(2, () =>
      hydrateEventData(
        'workflow.step.end',
        {
          runId: 'r',
          stepResults: { input: { x: 1 }, b: ok('new') },
          statePatch: [{ op: 'set', path: ['n'], value: 2 }],
        },
        stored({ input: { x: 0 }, a: ok('a'), b: ok('old'), __state: { stale: true } }, { n: 1, keep: true }),
      ),
    );

    expect(data.state).toEqual({ n: 2, keep: true });
    expect(data.stepResults).toEqual({ input: { x: 1 }, a: ok('a'), b: ok('new'), __state: { n: 2, keep: true } });
    expect(data).not.toHaveProperty('statePatch');
  });

  it('keeps a whole state the message carries, and leaves start events as sent', () => {
    runInStorageScope(2, () => {
      const handBack = hydrateEventData('workflow.step.end', { runId: 'r', state: { child: 1 } }, stored({}, { n: 1 }));
      expect(handBack.state).toEqual({ child: 1 });

      const start = { runId: 'r', initialState: { n: 0 } };
      expect(hydrateEventData('workflow.start', start, stored({ a: ok(1) }, { n: 1 }))).toBe(start);
    });
  });

  it('sends other events and other topics as they are, tagged with the version on `workflows`', async () => {
    const { pubsub, published } = recordingPubSub();
    const data = { runId: 'r', stepResults: { input: {}, a: ok(1) }, state: { n: 1 } };
    await runInStorageScope(2, async () => {
      await pubsub.publish('workflows', { type: 'workflow.end', runId: 'r', data });
      await pubsub.publish('workflow.events.v2.r', stepEnd(data));
    });

    expect(published[0]!.event.data).toEqual({ ...data, storageVersion: 2 });
    expect(published[1]!.event.data).toBe(data);
  });

  // #30236: a nested run's end carried its whole state twice, the transcript for a durable agent.
  it("sends a nested run's end with its state once, as a patch on the stored state unless it must go whole", async () => {
    const { pubsub, published } = recordingPubSub();
    const state = { log: 'big', n: 2 };
    const end = (runId: string) => ({
      type: 'workflow.end',
      runId,
      data: {
        runId,
        parentWorkflow: { workflowId: 'p', runId: 'pr', executionPath: [0] },
        stepResults: { a: ok(1), __state: state },
        prevResult: { ...ok(1), __state: state },
        state,
      },
    });
    const sent = [
      end('r'),
      end('r'),
      end('other'),
      { ...end('r'), data: { ...end('r').data, parentWorkflow: undefined } },
    ];
    const copies = structuredClone(sent);
    let keeps = false;
    await runInStorageScope(
      2,
      async () => {
        hydrateEventData('workflow.step.run', { runId: 'r' }, stored({}, { log: 'big', n: 1 }));
        await pubsub.publish('workflows', sent[0]!);
        keeps = true;
        await pubsub.publish('workflows', sent[1]!);
        keeps = false;
        // No stored base for this run here.
        await pubsub.publish('workflows', sent[2]!);
        // A root end: callers read it as published.
        await pubsub.publish('workflows', sent[3]!);
      },
      undefined,
      undefined,
      () => keeps,
    );
    await runInStorageScope(1, () => pubsub.publish('workflows', sent[0]!));

    const withoutState = { runId: 'r', parentWorkflow: { workflowId: 'p', runId: 'pr', executionPath: [0] } };
    const trimmed = { ...withoutState, stepResults: { a: ok(1) }, prevResult: ok(1), storageVersion: 2 };
    expect(published.map(({ event }) => event.data)).toEqual([
      { ...trimmed, statePatch: [{ op: 'set', path: ['n'], value: 2 }] },
      { ...trimmed, state },
      { ...trimmed, runId: 'other', state },
      { ...sent[3]!.data, storageVersion: 2 },
      sent[0]!.data,
    ]);
    expect(sent).toEqual(copies);
  });

  it('writes whole states as patches on the stored state, each against the last write', async () => {
    const store = new WorkflowsInMemory({ db: new InMemoryDB() });
    const appended = vi.spyOn(store, 'appendWorkflowRunEntries');
    const inner = createRunStorage({ storageVersion: 2, workflowName: 'wf', runId: 'r', getStore: async () => store });

    await runInStorageScope(2, async () => {
      const runStorage = scopedRunStorage('r', inner);
      await runStorage.writeSnapshot(stored({ input: {} }, { n: 1, keep: true }));
      await runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext: {}, state: { n: 2, keep: true } });
      await runStorage.writeState({ state: { n: 2, keep: true, added: 'x' }, requestContext: {} });
    });

    expect(appended.mock.calls.map(([args]) => args.statePatch)).toEqual([
      [{ op: 'set', path: ['n'], value: 2 }],
      [{ op: 'set', path: ['added'], value: 'x' }],
    ]);
    expect(await inner.loadState()).toEqual({ n: 2, keep: true, added: 'x' });
  });

  it('leaves storage v1 runs as they are', async () => {
    const { pubsub, published } = recordingPubSub();
    const inner = createRunStorage({
      storageVersion: 1,
      workflowName: 'wf',
      runId: 'r',
      getStore: async () => undefined,
    });
    const data = { runId: 'r', stepResults: { input: {}, a: ok(1) }, state: { n: 1 } };
    await runInStorageScope(1, async () => {
      await pubsub.publish('workflows', stepEnd(data));
      expect(scopedRunStorage('r', inner)).toBe(inner);
    });

    expect(published[0]!.event.data).toBe(data);
  });
});
