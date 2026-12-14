import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createStep, createWorkflow } from './index';

// Evented `setState` merges without validating, as it always has. `updateState` merges and
// validates the merged state on both storage versions.

/** Models a real broker, which JSON round-trips every event. */
class SerializingPubSub extends EventEmitterPubSub {
  async publish(topic: string, event: any) {
    return super.publish(topic, JSON.parse(JSON.stringify(event)));
  }
}

function roundTrip(value: unknown) {
  const json = JSON.stringify(value);
  return json === undefined ? value : JSON.parse(json);
}

/** Models a JSON-backed database: every argument to the workflows store is JSON round-tripped. */
async function jsonStore() {
  const storage = new MockStore();
  const store = (await storage.getStore('workflows'))! as any;
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(store))) {
    if (key === 'constructor' || typeof store[key] !== 'function') continue;
    const original = store[key].bind(store);
    store[key] = (...args: unknown[]) => original(...args.map(roundTrip));
  }
  return storage;
}

async function run(
  workflow: { createRun: () => Promise<any> },
  initialState: Record<string, unknown>,
  { json = false }: { json?: boolean } = {},
) {
  const mastra = new Mastra({
    logger: false,
    storage: json ? await jsonStore() : new MockStore(),
    workflows: { workflow: workflow as any },
    pubsub: json ? new SerializingPubSub() : new EventEmitterPubSub(),
  });
  await mastra.startWorkers();
  try {
    const result = await (
      await workflow.createRun()
    ).start({
      inputData: {},
      initialState,
      outputOptions: { includeState: true },
    });
    // A storage v2 result's `steps` is a loader.
    return {
      ...result,
      steps: typeof result.steps === 'function' ? await result.steps() : result.steps,
    } as any;
  } finally {
    await mastra.stopWorkers();
  }
}

function readStep() {
  return createStep({
    id: 'read',
    inputSchema: z.any(),
    outputSchema: z.any(),
    execute: async ({ getState }) => ({ ...(await getState()) }),
  });
}

describe.each([1, 2] as const)('evented step state writers on storage v%i', storageVersion => {
  it('merges the keys updateState is given', async () => {
    const stateSchema = z.object({ a: z.number(), b: z.number(), c: z.number() });
    const workflow = createWorkflow({
      id: `evented-updatestate-merges-v${storageVersion}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      stateSchema,
      options: { storageVersion },
    })
      .then(
        createStep({
          id: 'write',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          stateSchema,
          execute: async ({ updateState }) => {
            await updateState({ c: 9 });
            return {};
          },
        }),
      )
      .then(readStep())
      .commit();

    const result = await run(workflow, { a: 1, b: 10, c: 3 });

    expect(result.status).toBe('success');
    expect(result.steps.read.output).toStrictEqual({ a: 1, b: 10, c: 9 });
  });

  it('rejects an update whose merged state breaks the schema', async () => {
    const stateSchema = z
      .object({ a: z.number(), b: z.number() })
      .refine(state => state.a <= state.b, { message: 'a must be <= b' });
    const workflow = createWorkflow({
      id: `evented-updatestate-validates-merged-v${storageVersion}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      stateSchema,
      options: { storageVersion },
    })
      .then(
        createStep({
          id: 'write',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          stateSchema,
          execute: async ({ updateState }) => {
            await updateState({ a: 20 });
            return {};
          },
        }),
      )
      .then(readStep())
      .commit();

    const result = await run(workflow, { a: 1, b: 10 });

    expect(result.status).toBe('failed');
    expect(result.error.message).toMatch(/a must be <= b/);
  });

  it('still accepts a partial setState without validating it', async () => {
    const stateSchema = z.object({ a: z.number(), b: z.number() });
    const workflow = createWorkflow({
      id: `evented-setstate-partial-v${storageVersion}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      stateSchema,
      options: { storageVersion },
    })
      .then(
        createStep({
          id: 'write',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          stateSchema,
          execute: async ({ setState }) => {
            await setState({ a: 2 } as any);
            return {};
          },
        }),
      )
      .then(readStep())
      .commit();

    const result = await run(workflow, { a: 1, b: 10 });

    expect(result.status).toBe('success');
    expect(result.steps.read.output).toStrictEqual({ a: 2, b: 10 });
  });

  // Evented updateState used to spread the deletion marker back into the state
  // view, so getState() still had an own property for the removed key. (#33047)
  it('drops a key deleted with undefined from getState in the same step', async () => {
    const workflow = createWorkflow({
      id: `evented-updatestate-deletes-v${storageVersion}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      options: { storageVersion },
    })
      .then(
        createStep({
          id: 'write',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          execute: async ({ updateState, getState }) => {
            await updateState({ removable: undefined });
            const state = await getState();
            return {
              count: state.count,
              removablePresent: Object.hasOwn(state, 'removable'),
            };
          },
        }),
      )
      .then(readStep())
      .commit();

    const result = await run(workflow, { count: 5, removable: 'remove-me' });

    expect(result.status).toBe('success');
    expect(result.steps.write.output).toEqual({ count: 5, removablePresent: false });
    expect(result.steps.read.output).toEqual({ count: 5 });
    expect(Object.hasOwn(result.steps.read.output, 'removable')).toBe(false);
    expect(result.state).toEqual({ count: 5 });
    expect(Object.hasOwn(result.state ?? {}, 'removable')).toBe(false);
  });

  // Real stores and brokers JSON round-trip results, which drops an `undefined` deletion marker.
  it.each([
    ['in-memory', false],
    ['JSON', true],
  ])('drops a key a parallel branch deletes with undefined (%s transport)', async (_transport, json) => {
    const workflow = createWorkflow({
      id: `evented-updatestate-parallel-deletes-v${storageVersion}-${_transport}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      options: { storageVersion },
    })
      .parallel([
        createStep({
          id: 'remove',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          execute: async ({ updateState }) => {
            await updateState({ removable: undefined });
            return {};
          },
        }),
        createStep({
          id: 'add',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          execute: async ({ updateState }) => {
            await updateState({ added: 1 });
            return {};
          },
        }),
      ])
      .then(readStep())
      .commit();

    const result = await run(workflow, { count: 5, removable: 'remove-me' }, { json });

    expect(result.status).toBe('success');
    expect(result.steps.read.output).toEqual({ count: 5, added: 1 });
    expect(Object.hasOwn(result.steps.read.output, 'removable')).toBe(false);
    expect(Object.hasOwn(result.state ?? {}, 'removable')).toBe(false);
  });

  // A deletion must not be encoded as a value a step could also write.
  it("keeps a parallel branch's object value shaped like a deletion placeholder", async () => {
    const workflow = createWorkflow({
      id: `evented-updatestate-parallel-marker-value-v${storageVersion}`,
      inputSchema: z.object({}),
      outputSchema: z.any(),
      options: { storageVersion },
    })
      .parallel([
        createStep({
          id: 'write',
          inputSchema: z.object({}),
          outputSchema: z.any(),
          execute: async ({ updateState }) => {
            await updateState({ marker: { __mastraDeletedStateKey: true } });
            return {};
          },
        }),
        createStep({ id: 'noop', inputSchema: z.object({}), outputSchema: z.any(), execute: async () => ({}) }),
      ])
      .then(readStep())
      .commit();

    const result = await run(workflow, { count: 5 }, { json: true });

    expect(result.status).toBe('success');
    expect(result.steps.read.output).toEqual({ count: 5, marker: { __mastraDeletedStateKey: true } });
  });
});
