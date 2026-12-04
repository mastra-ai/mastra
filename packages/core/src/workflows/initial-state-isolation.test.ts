import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../events/event-emitter';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createEventedWorkflow, createWorkflow } from './create';
import { createStep } from './workflow';

const inputSchema = z.object({ amount: z.number() });
const outputSchema = z.number();
const stateSchema = z.object({
  total: z.number(),
  nested: z.object({ total: z.number() }),
  amounts: z.array(z.number()),
});

const add = createStep({
  id: 'add',
  inputSchema,
  outputSchema,
  stateSchema,
  execute: async ({ inputData: { amount }, state, setState }) => {
    const total = state.total + amount;
    state.nested.total += amount;
    state.amounts.push(amount);
    await setState({ ...state, total });
    return total;
  },
});

describe.each(['default', 'evented'] as const)('initial state on the %s engine', engine => {
  // Skipping schema parsing used to let the run mutate the caller's state (#31093).
  it.each([
    { name: 'validation off', validateInputs: false, withStateSchema: true },
    { name: 'no workflow state schema', validateInputs: true, withStateSchema: false },
    { name: 'validation on with a schema', validateInputs: true, withStateSchema: true },
  ])('isolates reused initial state with $name', async ({ validateInputs, withStateSchema }) => {
    const create = engine === 'evented' ? createEventedWorkflow : createWorkflow;
    const workflow = create({
      id: 'initial-state-isolation',
      inputSchema,
      outputSchema,
      stateSchema: withStateSchema ? stateSchema : undefined,
      options: { validateInputs },
    })
      .then(add)
      .commit();
    const mastra =
      engine === 'evented'
        ? new Mastra({
            logger: false,
            workflows: { workflow },
            storage: new MockStore(),
            pubsub: new EventEmitterPubSub(),
          })
        : undefined;

    const initialState = { total: 0, nested: { total: 0 }, amounts: [0] };
    try {
      await mastra?.startWorkers();
      const start = async (amount: number) =>
        (await workflow.createRun()).start({
          inputData: { amount },
          initialState,
          outputOptions: { includeState: true },
        });
      const first = await start(10);
      const second = await start(20);

      expect(first).toMatchObject({ status: 'success', result: 10 });
      expect(second).toMatchObject({ status: 'success', result: 20 });
      expect(first.state).toEqual({ total: 10, nested: { total: 10 }, amounts: [0, 10] });
      expect(second.state).toEqual({ total: 20, nested: { total: 20 }, amounts: [0, 20] });
      expect(initialState).toEqual({ total: 0, nested: { total: 0 }, amounts: [0] });
    } finally {
      await mastra?.stopWorkers();
    }
  });
});
