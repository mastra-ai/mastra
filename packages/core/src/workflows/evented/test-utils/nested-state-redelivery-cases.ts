/**
 * Shared cases for a nested run's `workflow.end` delivered again on storage v2 (#30236). The end
 * carries the nested run's state as a patch on its stored state, so a copy that arrives after that
 * stored state was deleted or pruned must not hand a partial state back to the parent. Run them
 * against each storage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import type { PubSub } from '../../../events/pubsub';
import type { Event } from '../../../events/types';
import { Mastra } from '../../../mastra';
import type { MastraStorage } from '../../../storage';
import { createStep, createWorkflow } from '../index';
import { RedeliveryDriver, snapshotClone } from './redelivery-driver';

const BIG = 'x'.repeat(10_000);
const looseObject = z.looseObject({});
/** The parent's state once its nested run handed back. */
const FINAL_STATE = { root: true, log: BIG };

/** A promise and the functions that settle it; `Promise.withResolvers` is newer than the library target. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(onResolve => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

/** What happens to an event the engine publishes: `'drop'` loses it, `'throw'` fails the publish. */
type Intercept = (topic: string, event: Omit<Event, 'id' | 'createdAt'>) => 'drop' | 'throw' | undefined;

function intercepted(inner: PubSub, intercept: Intercept): PubSub {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'publish') {
        return async (topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) => {
          const picked = intercept(topic, event);
          if (picked === 'drop') return;
          if (picked === 'throw') throw new Error('The broker is unavailable');
          return target.publish(topic, event, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A nested workflow that adds a large value to the state its parent started it with. */
function child(id: string, options: Record<string, unknown> = {}) {
  return createWorkflow({ id, inputSchema: z.any(), outputSchema: z.any(), stateSchema: looseObject, options })
    .then(
      createStep({
        id: 'grows',
        inputSchema: z.any(),
        outputSchema: z.any(),
        execute: async ({ inputData, getState, setState }) => {
          await setState({ ...(await getState()), log: BIG });
          return inputData;
        },
      }),
    )
    .commit();
}

/** Ends its run on success only when the run is not kept: the engine deletes it after its end. */
const deletesItself = {
  shouldPersistSnapshot: ({ workflowStatus }: { workflowStatus: string }) => workflowStatus !== 'success',
};

export function describeNestedStateRedeliveryCases({ getStorage }: { getStorage: () => MastraStorage }) {
  describe('nested run ends delivered again on storage v2 (#30236)', () => {
    let driver: RedeliveryDriver | undefined;
    let mastra: Mastra | undefined;
    afterEach(async () => {
      // Not `shutdown()`: it closes the store, which the cases share.
      await mastra?.stopWorkers();
      driver?.dispose();
      vi.restoreAllMocks();
      mastra = driver = undefined;
    });

    /**
     * A run ID no other test in the store used. Tests share one store, and the test setup makes
     * `randomUUID()` repeat from test to test, so each case also names its nested workflow apart.
     */
    const uniqueRunId = () => `${expect.getState().currentTestName?.replace(/\W+/g, '-')}-${Date.now()}`;

    async function stored(workflowName: string, runId: string) {
      const store = (await getStorage().getStore('workflows'))!;
      return store.loadWorkflowSnapshot({ workflowName, runId, storageVersion: 2 });
    }

    /** Starts a v2 parent that runs `nested`, then a step `after` that returns the parent's state. */
    async function start(nested: ReturnType<typeof child>, after?: () => Promise<void>, intercept?: Intercept) {
      const executions: string[] = [];
      const workflow = createWorkflow({
        id: 'nested-state-parent',
        inputSchema: z.any(),
        outputSchema: z.any(),
        stateSchema: looseObject,
        options: { storageVersion: 2 },
      })
        .then(nested)
        .then(
          createStep({
            id: 'after',
            inputSchema: z.any(),
            outputSchema: z.any(),
            execute: async ({ getState }) => {
              executions.push('after');
              await after?.();
              return getState();
            },
          }),
        )
        .commit();
      driver = new RedeliveryDriver();
      mastra = new Mastra({
        logger: false,
        storage: getStorage(),
        pubsub: intercept ? intercepted(driver.pubsub, intercept) : driver.pubsub,
        workflows: { parent: workflow },
      });
      await mastra.startWorkers();
      driver.assertEvented(workflow);
      const finishes: Event[] = [];
      await mastra.pubsub.subscribe('workflows-finish', event => void finishes.push(event));
      const run = await workflow.createRun({ runId: uniqueRunId() });
      const result = run.start({ inputData: {}, initialState: { root: true }, outputOptions: { includeState: true } });
      return { run, result, executions, finishes };
    }

    const nestedFinishes = (finishes: Event[], runId: string, type: string) =>
      finishes.filter(event => event.runId === runId && event.type === type);

    // Technical: the nested run is deleted after its end is handled (`deleteSnapshotAfterEnd`), so a
    // copy of the end finds no stored state to apply its patch to. A broker redelivers it after a
    // lost ack; on the in-process pubsub a failed cleanup does the same.
    it('a copy of the end of a nested run that deleted itself hands nothing back again', async () => {
      const afterStarted = deferred();
      const release = deferred();
      const nested = child('nested-state-deletes', deletesItself);
      const { result, executions, finishes } = await start(nested, async () => {
        afterStarted.resolve();
        await release.promise;
      });
      await afterStarted.promise;
      const end = driver!.workflowEvents('workflow.end', nested.id)[0]!;
      await expect.poll(() => stored(nested.id, end.runId)).toBeFalsy();

      const before = driver!.events.length;
      const { handled } = await driver!.redeliverEvent(end);
      expect(driver!.events.slice(before).filter(event => event.id !== end.id)).toEqual([]);
      expect(handled.map(({ result }) => result)).toEqual([{ ok: true }]);

      release.resolve();
      const done = await result;
      expect(done.status).toBe('success');
      expect((done as any).state).toEqual(FINAL_STATE);
      expect(executions).toEqual(['after']);
      expect(nestedFinishes(finishes, end.runId, 'workflow.end').map(event => event.data.state)).toEqual([FINAL_STATE]);
    }, 20_000);

    it('a copy of the end of a nested run that deleted itself still reports the cleanup a failure cut short', async () => {
      const nested = child('nested-state-cleanup', deletesItself);
      let failed = false;
      const { result, executions, finishes } = await start(nested, undefined, (topic, event) => {
        if (topic !== 'workflows-finish' || event.type !== 'workflow.finish-cleanup-complete') return undefined;
        if (event.data?.workflowId !== nested.id || failed) return undefined;
        failed = true;
        return 'throw';
      });

      const done = await result;
      expect(done.status).toBe('success');
      expect((done as any).state).toEqual(FINAL_STATE);
      const end = driver!.workflowEvents('workflow.end', nested.id)[0]!;
      // The delivery that failed after the delete is delivered again, and reports the cleanup.
      await expect.poll(() => nestedFinishes(finishes, end.runId, 'workflow.finish-cleanup-complete').length).toBe(1);
      expect(failed).toBe(true);
      expect(nestedFinishes(finishes, end.runId, 'workflow.end')).toHaveLength(1);
      expect(executions).toEqual(['after']);
    }, 20_000);

    // Technical: a finish prune replaces the stored state a patch would apply to, so such a
    // workflow's nested end carries its state whole.
    it('a copy of the end of a nested run its finish pruned hands back the state from before the prune', async () => {
      const nested = child('nested-state-prunes', {
        storageVersion: 2,
        pruneSnapshot: ({ snapshot }: { snapshot: Record<string, unknown> }) => ({ ...snapshot, value: {} }),
      });
      const { run, result } = await start(nested);
      expect((await result).status).toBe('success');
      const end = driver!.workflowEvents('workflow.end', nested.id)[0]!;
      expect((await stored(nested.id, end.runId))?.value).toEqual({});

      const before = driver!.events.length;
      const { handled } = await driver!.redeliverEvent(end);
      const handBacks = driver!.events
        .slice(before)
        .filter(event => event.type === 'workflow.step.end' && event.runId === run.runId);
      expect(handBacks.map(event => event.data.state)).toEqual([FINAL_STATE]);
      expect(handled.map(({ result }) => result)).toEqual([{ ok: true }]);
    }, 20_000);

    // Technical: time travel into the nested step reuses the nested run, and the new drive rewrites
    // its state. A copy of the first drive's end then patches that current state. A store with step
    // guards refuses its hand-back either way; without them the parent takes it, and an end that
    // carried the first drive's whole state rolled the parent's state back.
    it("a copy of a nested end from before the parent was time-travelled leaves the parent with the new drive's state", async () => {
      let drive = 0;
      const nested = createWorkflow({
        id: 'nested-state-time-travelled',
        inputSchema: z.any(),
        outputSchema: z.any(),
        stateSchema: looseObject,
      })
        .then(
          createStep({
            id: 'counts',
            inputSchema: z.any(),
            outputSchema: z.any(),
            execute: async ({ getState, setState }) => {
              drive++;
              await setState({ ...(await getState()), drive });
              return { drive };
            },
          }),
        )
        .commit();
      const secondDriveAfter = deferred();
      const release = deferred();
      const { run, result } = await start(nested, async () => {
        if (drive !== 2) return;
        secondDriveAfter.resolve();
        await release.promise;
      });
      expect((await result).status).toBe('success');
      const end = driver!.workflowEvents('workflow.end', nested.id)[0]!;

      const travelled = run.timeTravel({
        step: [nested.id, 'counts'],
        inputData: {},
        outputOptions: { includeState: true },
      });
      await secondDriveAfter.promise;
      await driver!.redeliverEvent(end);
      release.resolve();

      const done = await travelled;
      expect(done.status).toBe('success');
      expect((done as any).state).toEqual({ root: true, drive: 2 });
      expect((await stored('nested-state-parent', run.runId))?.value).toEqual({ root: true, drive: 2 });
    }, 20_000);

    // Accepted cost of dropping copies of handled ends: a nested run deleted from outside (a user
    // delete, a retention prune) after its last step and before its end is handled can't hand
    // back, and its parent step waits. The same delete one step earlier already breaks the run.
    it('drops the end of a nested run deleted from outside before its end was handled, and its parent waits', async () => {
      const nested = child('nested-state-deleted-outside');
      let held: Event | undefined;
      const endHeld = deferred();
      const { run, result, executions } = await start(nested, undefined, (topic, event) => {
        if (topic !== 'workflows' || event.type !== 'workflow.end' || event.data?.workflowId !== nested.id) {
          return undefined;
        }
        held = snapshotClone(event as Event);
        endHeld.resolve();
        return 'drop';
      });
      result.catch(error => console.error('A run left waiting by the test rejected', error));
      await endHeld.promise;

      const warn = vi.spyOn(mastra!.getLogger(), 'warn');
      const store = (await getStorage().getStore('workflows'))!;
      await store.deleteWorkflowRunById({ workflowName: nested.id, runId: held!.runId });
      // The end reaches a worker only now, as from a broker that held it.
      const { handled } = await driver!.redeliverEvent(held!, { viaPublish: true });

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('deleted before its end was handled'),
        expect.objectContaining({ runId: held!.runId, parentRunId: run.runId, parentStepId: nested.id }),
      );
      expect(handled.map(({ result }) => result)).toEqual([{ ok: true }]);
      expect(executions).toEqual([]);
      expect((await stored('nested-state-parent', run.runId))?.status).toBe('running');
    }, 20_000);
  });
}
