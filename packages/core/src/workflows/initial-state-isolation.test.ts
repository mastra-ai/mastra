/**
 * A caller's initialState object must not be mutated by a run, so reusing it
 * across runs gives every run the same starting state (#31093).
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createWorkflow } from './create';
import { createStep } from './workflow';

const stateSchema = z.object({ total: z.number().optional() });

function build({ validateInputs, withStateSchema }: { validateInputs: boolean; withStateSchema: boolean }) {
  const add = createStep({
    id: 'add',
    inputSchema: z.object({}),
    outputSchema: z.object({ total: z.number() }),
    stateSchema,
    execute: async ({ state, setState }) => {
      const total = (state.total ?? 0) + 10;
      await setState({ ...state, total });
      return { total };
    },
  });

  return createWorkflow({
    id: `initial-state-${validateInputs}-${withStateSchema}`,
    inputSchema: z.object({}),
    outputSchema: z.object({ total: z.number() }),
    ...(withStateSchema ? { stateSchema } : {}),
    options: { validateInputs },
  })
    .then(add)
    .commit();
}

describe('initialState isolation across runs', () => {
  it.each([
    { validateInputs: false, withStateSchema: true },
    { validateInputs: false, withStateSchema: false },
    { validateInputs: true, withStateSchema: true },
  ])('reusing one initialState object (%o) starts every run fresh', async opts => {
    const workflow = build(opts);
    const initialState: { total?: number } = {};

    const first = await (await workflow.createRun()).start({ inputData: {}, initialState });
    const second = await (await workflow.createRun()).start({ inputData: {}, initialState });

    expect(first.status).toBe('success');
    expect(second.status).toBe('success');
    expect(first.status === 'success' && first.result).toEqual({ total: 10 });
    expect(second.status === 'success' && second.result).toEqual({ total: 10 });
    expect(initialState).toEqual({});
  });
});
