/**
 * Shared cases for evented step occurrences that are replayed after a worker
 * dies, a lease expires, or a broker redelivers a finished event. Run them on
 * each store with workflow step guards (Postgres, libSQL), once per storage version.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../../../mastra';
import { MASTRA_AUTH_TOKEN_KEY, RequestContext } from '../../../request-context';
import type { MastraStorage } from '../../../storage';
import type { WorkflowOptions, WorkflowRunState } from '../../index';
import { createStep, createWorkflow as createEventedWorkflow } from '../index';
import { drainHandlers } from './redelivery-contract';
import { RedeliveryDriver } from './redelivery-driver';
import { WorkflowEventProcessor } from '../workflow-event-processor';

export function describeOccurrenceReplayCases({
  getStorage,
  storageVersion,
  countV1Snapshots,
}: {
  getStorage: () => MastraStorage;
  storageVersion: 1 | 2;
  /**
   * Counts the rows of the store's v1 snapshot table. Omit it when the caller checks the table
   * itself, for example to also cover its own cases.
   */
  countV1Snapshots?: () => Promise<number>;
}) {
  describe('evented occurrence replay', () => {
    let storage: MastraStorage;
    const createWorkflow = ((params: Parameters<typeof createEventedWorkflow>[0]) => {
      const options: WorkflowOptions<any> = { ...params.options, storageVersion };
      return createEventedWorkflow({ ...params, options });
    }) as typeof createEventedWorkflow;
    // Storage v1 keeps the run's state under `context.__state`, v2 as the snapshot's `value`.
    const stateOf = (snapshot: WorkflowRunState | null | undefined) =>
      storageVersion === 1 ? snapshot?.context.__state : snapshot?.value;
    beforeAll(() => {
      storage = getStorage();
    });
    // A v2 run must never fall back to the v1 snapshot table.
    afterAll(async () => {
      if (storageVersion === 2 && countV1Snapshots) expect(await countV1Snapshots()).toBe(0);
    });

    it.each([false, true])(
      'does not fail a finished run on redelivery with snapshot persistence %s',
      async persist => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        let calls = 0;
        const workflow = createWorkflow({
          id: `finished-replay-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
          options: { shouldPersistSnapshot: () => persist },
        })
          .then(
            createStep({
              id: 'finish',
              inputSchema: schema,
              outputSchema: schema,
              execute: async ({ inputData }) => {
                calls++;
                return inputData;
              },
            }),
          )
          .commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          expect(await run.start({ inputData: { n: 1 } })).toMatchObject({ status: 'success', result: { n: 1 } });
          const store = (await storage.getStore('workflows'))!;
          await expect
            .poll(async () =>
              Boolean(await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId })),
            )
            .toBe(persist);
          const original = driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
          for (const deliveryAttempt of [2, 3, 4]) {
            await driver.redeliverEvent(original, { deliveryAttempt });
          }
          expect(driver.events.filter(event => event.type === 'workflow.fail' && event.runId === run.runId)).toEqual(
            [],
          );
          expect(calls).toBe(1);
        } finally {
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      8_000,
    );

    it('fails promptly when a live run loses its snapshot inside a step', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const store = (await storage.getStore('workflows'))!;
      const workflow = createWorkflow({
        id: `missing-live-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
      })
        .then(
          createStep({
            id: 'delete-snapshot',
            inputSchema: schema,
            outputSchema: schema,
            execute: async ({ inputData, runId }) => {
              await store.deleteWorkflowRunById({ workflowName: workflow.id, runId });
              return inputData;
            },
          }),
        )
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        const result = await run.start({ inputData: { n: 1 } });
        expect(result.status).toBe('failed');
        expect(driver.events.filter(event => event.type === 'workflow.fail' && event.runId === run.runId)).toHaveLength(
          1,
        );
      } finally {
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 8_000);

    it.each(['step', 'workflow', 'nested-completion', 'snapshots-disabled'] as const)(
      'continues a saved %s loop result after the worker dies before publishing the next iteration',
      async bodyKind => {
        const driver = new RedeliveryDriver();
        const calls: number[] = [];
        const contexts: unknown[] = [];
        const conditions: number[] = [];
        const schema = z.object({ n: z.number() });
        const increment = createStep({
          id: 'increment',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData, requestContext, setState }) => {
            expect(requestContext.get(MASTRA_AUTH_TOKEN_KEY)).toBe('live-loop-recovery-token');
            contexts.push(requestContext.get('iteration'));
            requestContext.set('iteration', inputData.n + 1);
            calls.push(inputData.n + 1);
            await setState({ n: inputData.n + 1 });
            return { n: inputData.n + 1 };
          },
        });
        const body =
          bodyKind === 'workflow' || bodyKind === 'nested-completion'
            ? createWorkflow({ id: `nested-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
                .then(increment)
                .commit()
            : increment;
        const workflow = createWorkflow({
          id: `loop-crash-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
          stateSchema: schema,
          options: bodyKind === 'snapshots-disabled' ? { shouldPersistSnapshot: () => false } : undefined,
        })
          .dountil(body, async ({ inputData }) => {
            if (conditions.includes(inputData.n)) throw new Error('Committed loop decision was evaluated again');
            conditions.push(inputData.n);
            // A reclaimed completion must use its committed decision, even if a
            // condition consulting external state would now return another value.
            return inputData.n === 3 || conditions.filter(n => n === inputData.n).length > 1;
          })
          .commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { workflow } });
        const publish = driver.pubsub.publish.bind(driver.pubsub);
        let reached!: () => void;
        const saved = new Promise<void>(resolve => {
          reached = resolve;
        });
        const interrupted = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
          if (topic === 'workflows' && event.type === 'workflow.step.run' && event.data.prevResult?.output?.n === 1) {
            reached();
            return;
          }
          return publish(topic, event, options);
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const requestContext = new RequestContext();
          requestContext.set(MASTRA_AUTH_TOKEN_KEY, 'live-loop-recovery-token');
          const result = run.start({ inputData: { n: 0 }, initialState: { n: 0 }, requestContext });
          await saved;
          const store = await storage.getStore('workflows');
          const snapshot = await store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
          expect(snapshot?.context[body.id]).toMatchObject({ status: 'success', output: { n: 1 } });
          expect(snapshot?.requestContext).not.toHaveProperty(MASTRA_AUTH_TOKEN_KEY);
          expect(stateOf(snapshot)).toEqual({ n: 1 });
          expect(calls).toEqual([1]);
          const original =
            bodyKind === 'nested-completion'
              ? driver.events.find(event => event.type === 'workflow.step.end' && event.data.workflowId === body.id)!
              : driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
          interrupted.mockRestore();
          await driver.redeliverEvent(original);
          expect(await result).toMatchObject({ status: 'success', result: { n: 3 } });
          expect(calls).toEqual([1, 2, 3]);
          expect(conditions).toEqual([1, 2, 3]);
          if (bodyKind === 'step' || bodyKind === 'snapshots-disabled') expect(contexts).toEqual([undefined, 1, 2]);
        } finally {
          interrupted.mockRestore();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      20_000,
    );

    // Older workers only write storage v1, so only a v1 run can be left without occurrence metadata.
    it.skipIf(storageVersion === 2)(
      'finishes a loop when an older worker leaves saved rows without occurrence metadata',
      async () => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        const calls: number[] = [];
        const body = createStep({
          id: 'increment',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData }) => {
            calls.push(inputData.n + 1);
            return { n: inputData.n + 1 };
          },
        });
        const workflow = createWorkflow({
          id: `legacy-loop-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
        })
          .dountil(body, async ({ inputData }) => inputData.n === 3)
          .commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { workflow } });
        const publish = driver.pubsub.publish.bind(driver.pubsub);
        let legacyWrite = false;
        const olderWorker = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
          if (
            !legacyWrite &&
            topic === 'workflows' &&
            event.type === 'workflow.step.run' &&
            event.data.prevResult?.output?.n === 1
          ) {
            const store = await storage.getStore('workflows');
            const snapshot = await store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: event.runId });
            expect(snapshot?.context[body.id]).toMatchObject({ status: 'success', output: { n: 1 } });
            for (const result of Object.values(snapshot!.context)) {
              if (result?.metadata) delete result.metadata.startedBy;
            }
            await store!.persistWorkflowSnapshot({
              workflowName: workflow.id,
              runId: event.runId,
              snapshot: snapshot!,
            });
            legacyWrite = true;
          }
          return publish(topic, event, options);
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          expect(await run.start({ inputData: { n: 0 } })).toMatchObject({ status: 'success', result: { n: 3 } });
          expect(legacyWrite).toBe(true);
          expect(calls).toEqual([1, 2, 3]);
        } finally {
          olderWorker.mockRestore();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
    );

    it('continues with committed loop state when a slower duplicate loses completion', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      let release!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      let executions = 0;
      const states: unknown[] = [];
      const body = createStep({
        id: 'body',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData, getState, setState }) => {
          executions++;
          if (executions === 1) {
            await blocked;
            await setState({ n: 999 });
            return { n: 999 };
          }
          states.push(await getState());
          await setState({ n: inputData.n + 1 });
          return { n: inputData.n + 1 };
        },
      });
      const workflow = createWorkflow({
        id: `loop-race-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
        stateSchema: schema,
      })
        .dountil(body, async ({ inputData }) => inputData.n >= 2)
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
      const publish = driver.pubsub.publish.bind(driver.pubsub);
      let swallowed = false;
      const interrupted = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (
          !swallowed &&
          topic === 'workflows' &&
          event.type === 'workflow.step.run' &&
          event.data.prevResult?.output?.n === 1
        ) {
          swallowed = true;
          return;
        }
        return publish(topic, event, options);
      });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        const result = run.start({ inputData: { n: 0 }, initialState: { n: 0 } });
        await expect.poll(() => executions).toBe(1);
        const original = driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
        await driver.redeliverEvent(original);
        expect(swallowed).toBe(true);
        release();
        await expect.poll(() => executions, { timeout: 1_500 }).toBe(3);
        expect(await result).toMatchObject({ status: 'success', result: { n: 2 } });
        expect(states).toEqual([{ n: 0 }, { n: 1 }]);
      } finally {
        release();
        interrupted.mockRestore();
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 8_000);

    it('continues a suspended loop after approval without stranding the next iteration', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const calls: number[] = [];
      const body = createStep({
        id: 'approval',
        inputSchema: schema,
        outputSchema: schema,
        resumeSchema: z.object({ approved: z.boolean() }),
        suspendSchema: z.object({ approval: z.boolean() }),
        execute: async ({ inputData, resumeData, suspend }) => {
          if (inputData.n === 0 && !resumeData?.approved) return suspend({ approval: true });
          calls.push(inputData.n);
          return { n: inputData.n + 1 };
        },
      });
      const workflow = createWorkflow({ id: `loop-resume-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
        .dountil(body, async ({ inputData }) => inputData.n === 2)
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        expect(await run.start({ inputData: { n: 0 } })).toMatchObject({ status: 'suspended' });
        const result = run.resume({ resumeData: { approved: true } });
        await expect.poll(() => calls, { timeout: 1_500 }).toEqual([0, 1]);
        expect(await result).toMatchObject({ status: 'success', result: { n: 2 } });
      } finally {
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 8_000);

    // Storage v2 doesn't prune snapshots, so its runs only cover the unpruned cases.
    it.each(
      (
        [
          ['run', false],
          ['end', false],
          ['run', true],
          ['end', true],
        ] as const
      ).filter(([, prune]) => storageVersion === 1 || !prune),
    )(
      'continues a saved linear result after reclaiming step.%s with pruning %s',
      async (delivery, prune) => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        const calls: string[] = [];
        let releaseSecond!: () => void;
        const secondGate = new Promise<void>(resolve => {
          releaseSecond = resolve;
        });
        const first = createStep({
          id: 'first',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ requestContext, setState }) => {
            calls.push('first');
            requestContext.set('committed', true);
            await setState({ n: 1 });
            return { n: 1 };
          },
        });
        const second = createStep({
          id: 'second',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData, requestContext, getState }) => {
            calls.push('second');
            expect(requestContext.get('committed')).toBe(true);
            expect(requestContext.get(MASTRA_AUTH_TOKEN_KEY)).toBe('live-recovery-token');
            expect(await getState()).toEqual({ n: 1 });
            await secondGate;
            return { n: inputData.n + 1 };
          },
        });
        const workflow = createWorkflow({
          id: `linear-crash-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
          stateSchema: schema,
          options: prune
            ? {
                pruneSnapshot: ({ snapshot }) => ({
                  ...snapshot,
                  context: {
                    ...snapshot.context,
                    ...(snapshot.context.first?.status === 'success'
                      ? { first: { ...snapshot.context.first, output: {} } }
                      : {}),
                  } as WorkflowRunState['context'],
                }),
              }
            : undefined,
        })
          .then(first)
          .then(second)
          .commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
        const publish = driver.pubsub.publish.bind(driver.pubsub);
        let reached!: () => void;
        const saved = new Promise<void>(resolve => {
          reached = resolve;
        });
        const interrupted = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
          if (topic === 'workflows' && event.type === 'workflow.step.run' && event.data.executionPath[0] === 1) {
            reached();
            return;
          }
          return publish(topic, event, options);
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const requestContext = new RequestContext();
          requestContext.set(MASTRA_AUTH_TOKEN_KEY, 'live-recovery-token');
          const result = run.start({ inputData: { n: 0 }, initialState: { n: 0 }, requestContext });
          await saved;
          const original =
            delivery === 'run'
              ? driver.stepRuns({ spec: '0', runId: run.runId })[0]!
              : driver.events.find(event => event.type === 'workflow.step.end' && event.runId === run.runId)!;
          const store = (await storage.getStore('workflows'))!;
          expect(
            (await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId }))?.context.first,
          ).toMatchObject({ status: 'success', output: { n: 1 } });
          interrupted.mockRestore();
          await driver.redeliverEvent(
            delivery === 'end'
              ? {
                  ...original,
                  data: {
                    ...original.data,
                    prevResult: { ...original.data.prevResult, output: { n: 999 } },
                    state: { n: 999 },
                    requestContext: { committed: false, [MASTRA_AUTH_TOKEN_KEY]: 'live-recovery-token' },
                  },
                }
              : original,
          );
          await expect.poll(() => calls, { timeout: 1_500 }).toEqual(['first', 'second']);
          if (prune) {
            const snapshot = await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
            expect(snapshot?.context.first).toMatchObject({ output: {}, metadata: { __continuationStarted: true } });
            expect(snapshot?.context.second).toMatchObject({ status: 'running', payload: { n: 1 } });
            const deliveries = driver.deliveryCount({ spec: '1', runId: run.runId });
            await driver.redeliverEvent(original);
            expect(driver.deliveryCount({ spec: '1', runId: run.runId })).toBe(deliveries);
          }
          releaseSecond();
          expect(await result).toMatchObject({ status: 'success', result: { n: 2 } });
          const deliveries = driver.deliveryCount({ spec: '1', runId: run.runId });
          await driver.redeliverEvent(original);
          expect(driver.deliveryCount({ spec: '1', runId: run.runId })).toBe(deliveries);
          expect(calls).toEqual(['first', 'second']);
        } finally {
          releaseSecond();
          interrupted.mockRestore();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      8_000,
    );

    it.each(
      (
        [
          ['terminal', false],
          ['terminal', true],
          ['foreach', false],
          ['parallel', false],
          ['conditional', false],
          ['foreach', true],
          ['parallel', true],
          ['conditional', true],
        ] as const
      )
        .flatMap(([boundary, replay]) => [[boundary, replay, true] as const, [boundary, replay, false] as const])
        .filter(([, , prune]) => storageVersion === 1 || !prune),
    )(
      'retires results at a %s boundary with continuation replay %s and pruning %s',
      async (boundary, replay, prune) => {
        const driver = new RedeliveryDriver();
        const item = z.object({ n: z.number() });
        const items = z.array(item);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        const first = createStep({
          id: 'first',
          inputSchema: items,
          outputSchema: items,
          execute: async ({ inputData }) => inputData.map(({ n }) => ({ n: n + 1 })),
        });
        const second = createStep({
          id: 'second',
          inputSchema: items,
          outputSchema: items,
          execute: async ({ inputData }) => {
            expect(inputData).toEqual([{ n: 1 }]);
            await gate;
            return [{ n: 2 }];
          },
        });
        const each = createStep({
          id: 'each',
          inputSchema: item,
          outputSchema: item,
          execute: async ({ inputData }) => {
            expect(inputData).toEqual({ n: 1 });
            await gate;
            return { n: 2 };
          },
        });
        const third = createStep({
          id: 'third',
          inputSchema: items,
          outputSchema: items,
          execute: async ({ inputData }) => inputData.map(({ n }) => ({ n: n + 1 })),
        });
        const builder = createWorkflow({
          id: `prune-${boundary}-${randomUUID()}`,
          inputSchema: items,
          outputSchema: z.any(),
          options: prune
            ? {
                pruneSnapshot: ({ snapshot }) => ({
                  ...snapshot,
                  context: Object.fromEntries(
                    Object.entries(snapshot.context).map(([id, result]) => [
                      id,
                      result?.status === 'success' ? { ...result, output: { pruned: true } } : result,
                    ]),
                  ) as WorkflowRunState['context'],
                }),
              }
            : undefined,
        }).then(first);
        const workflow =
          boundary === 'foreach'
            ? builder.foreach(each).commit()
            : boundary === 'parallel'
              ? builder.parallel([second]).commit()
              : boundary === 'conditional'
                ? builder.branch([[async () => true, second]]).commit()
                : builder.then(second).then(third).commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
        const store = (await storage.getStore('workflows'))!;
        // The terminal handoff rewrites the whole run: a v1 snapshot or a v2 checkpoint.
        let terminalWriteFailed = false;
        const failTerminalWrite = (status: string) => {
          if (terminalWriteFailed || status !== 'success') return false;
          terminalWriteFailed = true;
          return true;
        };
        const persist = store.persistWorkflowSnapshot.bind(store);
        const checkpoint = store.writeWorkflowRunCheckpoint.bind(store);
        const failedPrune =
          boundary !== 'terminal' || !replay
            ? undefined
            : storageVersion === 1
              ? vi.spyOn(store, 'persistWorkflowSnapshot').mockImplementation(async args => {
                  if (failTerminalWrite(args.snapshot.status)) throw new Error('Terminal prune write interrupted');
                  return persist(args);
                })
              : vi.spyOn(store, 'writeWorkflowRunCheckpoint').mockImplementation(async args => {
                  if (failTerminalWrite(args.header.status)) throw new Error('Terminal checkpoint write interrupted');
                  return checkpoint(args);
                });
        const publish = driver.pubsub.publish.bind(driver.pubsub);
        const interrupted = replay
          ? vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
              if (event.type === 'workflow.step.run' && event.data.executionPath?.[0] === 1) return;
              return publish(topic, event, options);
            })
          : undefined;
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const result = run.start({ inputData: [{ n: 0 }] });
          if (replay) {
            const committed = await driver.waitForStepEnd({ spec: '0', runId: run.runId });
            await expect
              .poll(() =>
                interrupted!.mock.calls.some(
                  ([, event]) => event.type === 'workflow.step.run' && event.data.executionPath?.[0] === 1,
                ),
              )
              .toBe(true);
            interrupted!.mockRestore();
            await driver.redeliverEvent(committed);
          }
          await expect
            .poll(async () => {
              const snapshot = await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
              return snapshot?.context.first;
            })
            .toMatchObject({
              output: prune ? { pruned: true } : [{ n: 1 }],
              metadata: { __continuationStarted: true },
            });
          const predecessor = await driver.waitForStepEnd({ spec: '0', runId: run.runId });
          const continuations = driver.deliveryCount({ spec: '1', runId: run.runId });
          await driver.redeliverEvent(predecessor);
          expect(driver.deliveryCount({ spec: '1', runId: run.runId })).toBe(continuations);
          release();
          if (failedPrune) {
            await expect.poll(() => terminalWriteFailed).toBe(true);
            const terminalEnd = driver.events.find(
              event => event.type === 'workflow.end' && event.runId === run.runId,
            )!;
            const replayed = await driver.redeliverEvent(terminalEnd);
            expect(replayed.handled[0]?.result).toEqual({ ok: true });
          }
          expect(await result).toMatchObject({
            status: 'success',
            result: boundary === 'terminal' ? [{ n: 3 }] : boundary === 'foreach' ? [{ n: 2 }] : { second: [{ n: 2 }] },
          });
          const finalId = boundary === 'terminal' ? 'third' : boundary === 'foreach' ? 'each' : 'second';
          await expect
            .poll(async () => {
              const snapshot = await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
              return snapshot?.context[finalId];
            })
            .toMatchObject({
              status: 'success',
              output: prune ? { pruned: true } : boundary === 'terminal' ? [{ n: 3 }] : [{ n: 2 }],
            });
          await driver.redeliverEvent(predecessor);
          expect(driver.deliveryCount({ spec: '1', runId: run.runId })).toBe(continuations);
          if (boundary === 'terminal') {
            const terminalEnds = driver.events.filter(event => event.type === 'workflow.end').length;
            const terminalRun = driver.stepRuns({ spec: '2', runId: run.runId })[0]!;
            const terminalEnd = await driver.waitForStepEnd({ spec: '2', runId: run.runId });
            await driver.redeliverEvent(terminalRun);
            await driver.redeliverEvent(terminalEnd);
            expect(driver.events.filter(event => event.type === 'workflow.end')).toHaveLength(terminalEnds);
            const completed = await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
            expect(completed?.result).toMatchObject({ status: 'success', output: [{ n: 3 }] });
          }
        } finally {
          failedPrune?.mockRestore();
          interrupted?.mockRestore();
          release();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      8_000,
    );

    it('restarts a completed boundary whose successor reuses the step ID', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const calls: number[] = [];
      const body = createStep({
        id: 'body',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData }) => {
          calls.push(inputData.n);
          return { n: inputData.n + 1 };
        },
      });
      const workflow = createWorkflow({
        id: `restart-reused-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
      })
        .then(body)
        .then(body)
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
      const publish = driver.pubsub.publish.bind(driver.pubsub);
      let reached!: () => void;
      const saved = new Promise<void>(resolve => {
        reached = resolve;
      });
      const interrupted = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (topic === 'workflows' && event.type === 'workflow.step.run' && event.data.executionPath[0] === 1) {
          reached();
          return;
        }
        return publish(topic, event, options);
      });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        void run.start({ inputData: { n: 0 } });
        await saved;
        interrupted.mockRestore();
        const restarted = await workflow.createRun({ runId: run.runId });
        const result = restarted.restart();
        await expect.poll(() => calls, { timeout: 1_500 }).toEqual([0, 1]);
        expect(await result).toMatchObject({ status: 'success', result: { n: 2 } });
      } finally {
        interrupted.mockRestore();
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 8_000);

    it.each(['step', 'parallel', 'foreach', 'nested'] as const)(
      'removes recovery-only snapshots after a %s suspension but preserves resumable snapshots',
      async kind => {
        for (const persistSuspended of [false, true]) {
          let shouldPersistSuspended = persistSuspended;
          const driver = new RedeliveryDriver();
          const schema = z.object({ n: z.number() });
          const pause = createStep({
            id: 'pause',
            inputSchema: schema,
            outputSchema: schema,
            execute: async ({ suspend }) => suspend({ reason: 'approval' }),
          });
          const child = createWorkflow({ id: `child-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
            .then(pause)
            .commit();
          // The input schema depends on `kind`, which the builder's types can't follow.
          const workflow: any = createWorkflow({
            id: `suspend-${randomUUID()}`,
            inputSchema: kind === 'foreach' ? z.array(schema) : schema,
            outputSchema: z.any(),
            options: {
              shouldPersistSnapshot: ({ workflowStatus }) => shouldPersistSuspended && workflowStatus === 'suspended',
            },
          });
          if (kind === 'parallel') workflow.parallel([pause]);
          else if (kind === 'foreach') workflow.foreach(pause);
          else workflow.then(kind === 'nested' ? child : pause);
          workflow.commit();
          const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
          try {
            await mastra.startWorkers();
            const run = await workflow.createRun();
            const result = run.start({ inputData: kind === 'foreach' ? [{ n: 0 }] : { n: 0 } });
            expect(await result).toMatchObject({ status: 'suspended' });
            const store = await storage.getStore('workflows');
            await vi.waitFor(async () => {
              const snapshot = await store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
              if (persistSuspended) expect(snapshot?.status).toBe('suspended');
              else expect(snapshot).toBeNull();
            });
            if (persistSuspended && kind === 'step') {
              shouldPersistSuspended = false;
              expect(await run.resume({ resumeData: {} })).toMatchObject({ status: 'suspended' });
              // The suspend handler goes on after the caller hears of the suspension.
              await drainHandlers();
              expect(await store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId })).toMatchObject({
                context: { pause: { status: 'suspended', suspendPayload: { reason: 'approval' } } },
              });
            }
          } finally {
            try {
              await mastra.stopWorkers();
            } finally {
              driver.dispose();
            }
          }
        }
      },
      20_000,
    );

    it.each(['step', 'loop'] as const)(
      'retries a saved failed %s after the worker dies before publishing its retry',
      async kind => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        let calls = 0;
        const increment = createStep({
          id: 'increment',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData }) => {
            if (++calls === 1) throw new Error('Transient failure');
            return { n: inputData.n + 1 };
          },
        });
        const workflow = createWorkflow({
          id: `retry-crash-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
          retryConfig: { attempts: 1, delay: 0 },
        });
        if (kind === 'loop') workflow.dountil(increment, async ({ inputData }) => inputData.n === 1);
        else workflow.then(increment);
        workflow.commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { workflow } });
        const publish = driver.pubsub.publish.bind(driver.pubsub);
        let reached!: () => void;
        const saved = new Promise<void>(resolve => {
          reached = resolve;
        });
        const interrupted = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
          if (topic === 'workflows' && event.type === 'workflow.step.run' && event.data.retryCount === 1) {
            reached();
            return;
          }
          return publish(topic, event, options);
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const result = run.start({ inputData: { n: 0 } });
          await saved;
          const store = await storage.getStore('workflows');
          expect(
            (await store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId }))?.context.increment
              ?.status,
          ).toBe('failed');
          expect(calls).toBe(1);
          interrupted.mockRestore();
          const original = structuredClone(driver.stepRuns({ spec: '0', runId: run.runId })[0]!);
          // Storage v2 events don't carry step results: each dispatch loads them from the stored run.
          if (storageVersion === 1) {
            expect(original.data.stepResults.increment?.metadata?.startedBy).not.toBe(original.id);
          }
          await driver.redeliverEvent(original);
          if (storageVersion === 1) {
            const retry = driver.stepRuns({ spec: '0', runId: run.runId }).at(-1)!;
            expect(retry.data.stepResults.increment).toMatchObject({
              status: 'failed',
              metadata: { startedBy: original.id },
            });
          }
          expect(await result).toMatchObject({ status: 'success', result: { n: 1 } });
          expect(calls).toBe(2);
        } finally {
          interrupted.mockRestore();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      20_000,
    );

    it('does not repeat loop bodies or rewind newer state when completed events are reclaimed', async () => {
      const driver = new RedeliveryDriver();
      const calls: number[] = [];
      const schema = z.object({ n: z.number() });
      const increment = createStep({
        id: 'increment',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData, setState }) => {
          const n = inputData.n + 1;
          calls.push(n);
          await setState({ n });
          return { n };
        },
      });
      let release!: () => void;
      let entered!: () => void;
      const blocked = new Promise<void>(resolve => {
        release = resolve;
      });
      const started = new Promise<void>(resolve => {
        entered = resolve;
      });
      const checkpoint = createStep({
        id: 'checkpoint',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData }) => {
          entered();
          await blocked;
          return inputData;
        },
      });
      const workflow = createWorkflow({
        id: `occurrences-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
        stateSchema: schema,
      })
        .dountil(increment, async ({ inputData }) => inputData.n === 3)
        .then(checkpoint)
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { workflow } });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        const result = run.start({ inputData: { n: 0 }, initialState: { n: 0 } });
        await started;
        const store = await storage.getStore('workflows');
        const load = () => store!.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId });
        const before = await load();
        expect(stateOf(before)).toEqual({ n: 3 });
        const completion = driver.events.find(event => event.type === 'workflow.step.end');
        expect(completion).toBeDefined();
        expect(calls).toEqual([1, 2, 3]);
        await driver.redeliverEvent(completion!);
        expect(await load()).toEqual(before);
        const stepRun = driver.stepRuns({ spec: '0', runId: run.runId }).at(-1)!;
        await driver.redeliverEvent(stepRun);
        expect(calls).toEqual([1, 2, 3]);
        release();
        expect(await result).toMatchObject({ status: 'success', result: { n: 3 } });
      } finally {
        release();
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 20_000);

    // Two copies of a step run at once. The first fails and saves its attempt; the second then
    // succeeds and finds that failure saved. The run follows the failed attempt's retry.
    it.each(['step', 'loop body'] as const)(
      'retries a %s whose overlapping copy failed first instead of failing the run',
      async kind => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        const releases: Array<() => void> = [];
        const held = [0, 1].map(() => new Promise<void>(resolve => releases.push(resolve)));
        let calls = 0;
        const flaky = createStep({
          id: 'flaky',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData }) => {
            const call = ++calls;
            await held[call - 1];
            if (call === 1) throw new Error('Transient failure');
            return inputData;
          },
        });
        const workflow = createWorkflow({
          id: `overlap-fail-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
          // The delay keeps the retry from claiming the step before the second copy's step end.
          retryConfig: { attempts: 1, delay: 1_000 },
        });
        if (kind === 'loop body') workflow.dountil(flaky, async () => true);
        else workflow.then(flaky);
        workflow.commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const result = run.start({ inputData: { n: 0 } });
          await expect.poll(() => calls).toBe(1);
          const original = driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
          const copy = driver.redeliverEvent(original);
          await expect.poll(() => calls).toBe(2);
          releases[0]!();
          const store = (await storage.getStore('workflows'))!;
          await expect
            .poll(
              async () =>
                (await store.loadWorkflowSnapshot({ workflowName: workflow.id, runId: run.runId }))?.context.flaky
                  ?.status,
            )
            .toBe('failed');
          releases[1]!();
          await copy;
          expect(await result).toMatchObject({ status: 'success', result: { n: 0 } });
          expect(calls).toBe(3);
        } finally {
          releases.forEach(resolve => resolve());
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      20_000,
    );

    // Two copies of a step run at once and both bail. The first ends the run; the second must not
    // replace the saved result or end the run again.
    it('keeps the first bail when an overlapping copy of the step bails too', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const releases: Array<() => void> = [];
      const held = [0, 1].map(() => new Promise<void>(resolve => releases.push(resolve)));
      let calls = 0;
      const workflow = createWorkflow({
        id: `overlap-bail-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
      })
        .then(
          createStep({
            id: 'bails',
            inputSchema: schema,
            outputSchema: schema,
            execute: async ({ bail }) => {
              const call = ++calls;
              await held[call - 1];
              return bail({ n: call });
            },
          }),
        )
        .commit();
      const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        const result = run.start({ inputData: { n: 0 } });
        await expect.poll(() => calls).toBe(1);
        const original = driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
        const copy = driver.redeliverEvent(original);
        await expect.poll(() => calls).toBe(2);
        releases[0]!();
        expect(await result).toMatchObject({ status: 'success', result: { n: 1 } });
        releases[1]!();
        await copy;
        await drainHandlers();
        const stored = await (await storage.getStore('workflows'))!.loadWorkflowSnapshot({
          workflowName: workflow.id,
          runId: run.runId,
        });
        expect(stored?.context.bails).toMatchObject({ output: { n: 1 } });
        expect(driver.events.filter(e => e.type === 'workflow.end' && e.runId === run.runId)).toHaveLength(1);
      } finally {
        releases.forEach(resolve => resolve());
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 20_000);

    // Two copies of a step run at once: the first bails, the second returns a result. The second
    // loses the completion to the saved bail and must end the run with it, not continue to the next
    // step or, for a loop body, the next iteration. (COR-1667)
    it.each(['step', 'loop'] as const)(
      'does not continue past a bail when an overlapping copy of a %s finishes after it',
      async shape => {
        const driver = new RedeliveryDriver();
        const schema = z.object({ n: z.number() });
        const releases: Array<() => void> = [];
        const held = [0, 1].map(() => new Promise<void>(resolve => releases.push(resolve)));
        let calls = 0;
        let afterCalls = 0;
        const bails = createStep({
          id: 'bails',
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ bail }) => {
            const call = ++calls;
            await held[call - 1];
            return call === 1 ? bail({ n: 1 }) : { n: 2 };
          },
        });
        const first = createWorkflow({
          id: `overlap-bail-success-${randomUUID()}`,
          inputSchema: schema,
          outputSchema: schema,
        });
        const workflow = (shape === 'step' ? first.then(bails) : first.dowhile(bails, async () => true))
          .then(
            createStep({
              id: 'after',
              inputSchema: schema,
              outputSchema: schema,
              execute: async () => {
                afterCalls++;
                return { n: 3 };
              },
            }),
          )
          .commit();
        const mastra = new Mastra({ storage, pubsub: driver.pubsub, workflows: { [workflow.id]: workflow } });
        // Hold the bail's run end so the run is still open when the second copy's step end arrives.
        let releaseEnd!: () => void;
        const endHeld = new Promise<void>(resolve => {
          releaseEnd = resolve;
        });
        let endReached!: () => void;
        const endStarted = new Promise<void>(resolve => {
          endReached = resolve;
        });
        const prototype = WorkflowEventProcessor.prototype as any;
        const endWorkflow = prototype.endWorkflow;
        let endHeldOnce = false;
        const slowEnd = vi.spyOn(prototype, 'endWorkflow').mockImplementation(async function (this: any, ...args) {
          if (!endHeldOnce) {
            endHeldOnce = true;
            endReached();
            await endHeld;
          }
          return endWorkflow.apply(this, args);
        });
        const stepEnds: Promise<unknown>[] = [];
        const processStepEnd = prototype.processWorkflowStepEnd;
        const trackedStepEnd = vi.spyOn(prototype, 'processWorkflowStepEnd').mockImplementation(function (
          this: any,
          ...args
        ) {
          const handled = processStepEnd.apply(this, args);
          stepEnds.push(handled);
          return handled;
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const result = run.start({ inputData: { n: 0 } });
          await expect.poll(() => calls).toBe(1);
          const original = driver.stepRuns({ spec: '0', runId: run.runId })[0]!;
          const copy = driver.redeliverEvent(original);
          await expect.poll(() => calls).toBe(2);
          releases[0]!();
          await endStarted;
          releases[1]!();
          await copy;
          // A step's result is handled by its step end, a loop body's by the step run itself.
          if (shape === 'step') await expect.poll(() => stepEnds.length).toBeGreaterThanOrEqual(1);
          await Promise.allSettled(stepEnds);
          // The adopting copy ends the run itself, while the original's end is still held.
          expect(await result).toMatchObject({ status: 'success', result: { n: 1 } });
          releaseEnd();
          await drainHandlers();
          expect(afterCalls).toBe(0);
          expect(calls).toBe(2);
          // The original step run and its copy, and no further iteration of a loop body.
          expect(driver.stepRuns({ spec: '0', runId: run.runId })).toHaveLength(2);
          expect(driver.stepRuns({ spec: '1', runId: run.runId })).toHaveLength(0);
        } finally {
          releases.forEach(resolve => resolve());
          releaseEnd();
          slowEnd.mockRestore();
          trackedStepEnd.mockRestore();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      20_000,
    );

    /**
     * Steps that count their executions. `held` waits inside its first execution until released,
     * and `flaky` fails its first execution.
     */
    function countingSteps() {
      const calls: Record<string, number> = {};
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let entered!: () => void;
      const heldEntered = new Promise<void>(resolve => {
        entered = resolve;
      });
      const step = (id: string) =>
        createStep({
          id,
          inputSchema: z.any(),
          outputSchema: z.any(),
          execute: async () => {
            calls[id] = (calls[id] ?? 0) + 1;
            if (id === 'held' && calls[id] === 1) {
              entered();
              await released;
            }
            if (id === 'flaky' && calls[id] === 1) throw new Error('Transient failure');
            return { done: id };
          },
        });
      return { calls, step, release, heldEntered };
    }

    // A late copy of a finished step's `workflow.step.run`, published again under a new ID while the
    // run is in a later step. The workflows decline running snapshots, so only the step guard
    // decides. The copy expected no occurrence of the step, so the guard refuses it. Storage v2 used
    // to read the expected occurrence from the stored step and run the step again (COR-1666).
    it.each(['linear', 'parallel branch', 'after a sleep', 'nested run', 'retried with a delay'] as const)(
      'runs a finished step once when a late copy of its step run arrives (%s)',
      async kind => {
        const driver = new RedeliveryDriver();
        const { calls, step, release, heldEntered } = countingSteps();
        const options: WorkflowOptions<any> = {
          shouldPersistSnapshot: ({ workflowStatus }) => workflowStatus !== 'running',
        };
        const build = (id: string) =>
          createWorkflow({ id: `${id}-${randomUUID()}`, inputSchema: z.any(), outputSchema: z.any(), options });
        const child = build('late-copy-child').then(step('copied')).then(step('held')).commit();
        const workflow =
          kind === 'linear'
            ? build('late-copy').then(step('copied')).then(step('held')).commit()
            : kind === 'parallel branch'
              ? build('late-copy')
                  .parallel([step('copied'), step('other')])
                  .then(step('held'))
                  .commit()
              : kind === 'after a sleep'
                ? build('late-copy').sleep(1).then(step('copied')).then(step('held')).commit()
                : kind === 'nested run'
                  ? build('late-copy').then(child).commit()
                  : createWorkflow({
                      id: `late-copy-${randomUUID()}`,
                      inputSchema: z.any(),
                      outputSchema: z.any(),
                      options,
                      retryConfig: { attempts: 1, delay: 20 },
                    })
                      .then(step('flaky'))
                      .then(step('held'))
                      .commit();
        const copiedId = kind === 'retried with a delay' ? 'flaky' : 'copied';
        const [copiedWorkflow, copiedPath] =
          kind === 'nested run'
            ? [child.id, '0']
            : kind === 'parallel branch'
              ? [workflow.id, '0,0']
              : [workflow.id, kind === 'after a sleep' ? '1' : '0'];
        const mastra = new Mastra({
          storage,
          pubsub: driver.pubsub,
          workflows: { [workflow.id]: workflow, [child.id]: child },
        });
        try {
          await mastra.startWorkers();
          const run = await workflow.createRun();
          const result = run.start({ inputData: {} });
          await heldEntered;
          // The first delivery of the step: for the retried step, its failed attempt.
          const original = driver.stepRuns({ spec: `${copiedWorkflow}@${copiedPath}` })[0]!;
          await driver.redeliverEvent(original, { viaPublish: true });
          release();
          expect(await result).toMatchObject({ status: 'success' });
          await drainHandlers();
          expect(calls).toMatchObject({ [copiedId]: kind === 'retried with a delay' ? 2 : 1, held: 1 });
        } finally {
          release();
          try {
            await mastra.stopWorkers();
          } finally {
            driver.dispose();
          }
        }
      },
      20_000,
    );

    // A late copy of an earlier iteration's nested `workflow.end`, published again under a new ID
    // while a later iteration runs. Its hand-back is refused as the end of an occurrence the loop
    // already left. Storage v2 used to complete the running iteration with it, so the condition and
    // the next body ran again (COR-1666).
    it("runs each iteration of a loop over a nested workflow once when a late copy of an earlier iteration's end arrives", async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const executions: string[] = [];
      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let secondStarted!: () => void;
      const second = new Promise<void>(resolve => {
        secondStarted = resolve;
      });
      const inc = createStep({
        id: 'inc',
        inputSchema: schema,
        outputSchema: schema,
        execute: async ({ inputData }) => {
          executions.push(`body:${inputData.n + 1}`);
          if (inputData.n === 1) {
            secondStarted();
            await released;
          }
          return { n: inputData.n + 1 };
        },
      });
      const child = createWorkflow({
        id: `loop-copy-body-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
      })
        .then(inc)
        .commit();
      const workflow = createWorkflow({ id: `loop-copy-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
        .dountil(child, async ({ inputData }) => {
          executions.push(`cond:${inputData.n}`);
          return inputData.n >= 3;
        })
        .commit();
      const mastra = new Mastra({
        storage,
        pubsub: driver.pubsub,
        workflows: { [workflow.id]: workflow, [child.id]: child },
      });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        const result = run.start({ inputData: { n: 0 } });
        await second;
        const firstEnd = driver.events.find(
          event => event.type === 'workflow.end' && event.data.workflowId === child.id,
        )!;
        await driver.redeliverEvent(firstEnd, { viaPublish: true });
        release();
        expect(await result).toMatchObject({ status: 'success', result: { n: 3 } });
        await drainHandlers();
        expect(executions).toEqual(['body:1', 'cond:1', 'body:2', 'cond:2', 'body:3', 'cond:3']);
      } finally {
        release();
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 20_000);

    // Events from a worker that predates COR-1666 carry no sender stamp on step messages and none on
    // parent descriptors. A worker with the change must then run the step guards as before, and the
    // run finishes with every step run once, through a nested step and a loop over a nested workflow.
    it('finishes a run whose step events carry no sender stamps, as an older worker sends them', async () => {
      const driver = new RedeliveryDriver();
      const schema = z.object({ n: z.number() });
      const executions: string[] = [];
      const inc = (id: string) =>
        createStep({
          id,
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData }) => {
            executions.push(`${id}:${inputData.n}`);
            return { n: inputData.n + 1 };
          },
        });
      const nested = createWorkflow({
        id: `old-format-nested-${randomUUID()}`,
        inputSchema: schema,
        outputSchema: schema,
      })
        .then(inc('inner'))
        .commit();
      const body = createWorkflow({ id: `old-format-body-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
        .then(inc('body'))
        .commit();
      const workflow = createWorkflow({ id: `old-format-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
        .then(inc('first'))
        .then(nested)
        .dountil(body, async ({ inputData }) => inputData.n >= 4)
        .then(inc('last'))
        .commit();
      const mastra = new Mastra({
        storage,
        pubsub: driver.pubsub,
        workflows: { [workflow.id]: workflow, [nested.id]: nested, [body.id]: body },
      });
      const withoutStamp = (descriptor: Record<string, any> | undefined): Record<string, any> | undefined => {
        if (!descriptor) return descriptor;
        const { startedBy: _startedBy, parentWorkflow, ...rest } = descriptor;
        return { ...rest, ...(parentWorkflow && { parentWorkflow: withoutStamp(parentWorkflow) }) };
      };
      const publish = driver.pubsub.publish.bind(driver.pubsub);
      let stripped = 0;
      const olderWorker = vi.spyOn(driver.pubsub, 'publish').mockImplementation(async (topic, event, options) => {
        if (topic !== 'workflows' || !event.data) return publish(topic, event, options);
        const { sentStartedBy, parentWorkflow, parentContext, ...data } = event.data;
        if (sentStartedBy !== undefined || parentWorkflow?.startedBy || parentContext?.startedBy) stripped++;
        return publish(
          topic,
          {
            ...event,
            data: {
              ...data,
              ...(parentWorkflow && { parentWorkflow: withoutStamp(parentWorkflow) }),
              ...(parentContext && { parentContext: withoutStamp(parentContext) }),
            },
          },
          options,
        );
      });
      try {
        await mastra.startWorkers();
        const run = await workflow.createRun();
        expect(await run.start({ inputData: { n: 0 } })).toMatchObject({ status: 'success', result: { n: 5 } });
        await drainHandlers();
        expect(executions).toEqual(['first:0', 'inner:1', 'body:2', 'body:3', 'last:4']);
        // Storage v1 events carry their step results, and no stamps of their own.
        if (storageVersion === 2) expect(stripped).toBeGreaterThan(0);
        else expect(stripped).toBe(0);
      } finally {
        olderWorker.mockRestore();
        try {
          await mastra.stopWorkers();
        } finally {
          driver.dispose();
        }
      }
    }, 20_000);
  });
}
