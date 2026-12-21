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

type Nested = { tags: string[]; meta: { count: number }; sparse: unknown[] };

function buildNested() {
  const mutate = createStep({
    id: 'mutate',
    inputSchema: z.object({}),
    outputSchema: z.object({ sparseKeys: z.array(z.string()), sparseLength: z.number() }),
    execute: async ({ state }) => {
      const s = state as Nested;
      const seen = { sparseKeys: Object.keys(s.sparse), sparseLength: s.sparse.length };
      s.tags.push('mutated');
      s.meta.count += 1;
      s.sparse.push('mutated');
      return seen;
    },
  });

  return createWorkflow({
    id: 'initial-state-nested',
    inputSchema: z.object({}),
    outputSchema: z.object({ sparseKeys: z.array(z.string()), sparseLength: z.number() }),
    options: { validateInputs: false },
  })
    .then(mutate)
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

  it('a step mutating nested state reaches neither the caller seed nor an earlier run', async () => {
    const workflow = buildNested();
    // eslint-disable-next-line no-sparse-arrays
    const initialState: Nested = { tags: ['a'], meta: { count: 0 }, sparse: ['x', , 'z'] };

    const first = await (
      await workflow.createRun()
    ).start({
      inputData: {},
      initialState,
      outputOptions: { includeState: true },
    });
    const firstState = structuredClone((first as { state?: unknown }).state);
    const second = await (
      await workflow.createRun()
    ).start({
      inputData: {},
      initialState,
      outputOptions: { includeState: true },
    });

    expect(first.status).toBe('success');
    expect(second.status).toBe('success');
    // The step sees the seed's holes and length, not a compacted copy.
    expect(first.status === 'success' && first.result).toEqual({ sparseKeys: ['0', '2'], sparseLength: 3 });
    expect(second.status === 'success' && second.result).toEqual({ sparseKeys: ['0', '2'], sparseLength: 3 });

    expect(initialState.tags).toEqual(['a']);
    expect(initialState.meta).toEqual({ count: 0 });
    expect(initialState.sparse.length).toBe(3);
    expect(Object.keys(initialState.sparse)).toEqual(['0', '2']);

    // The second run didn't write through to the state the first run handed back.
    expect((first as { state?: unknown }).state).toEqual(firstState);
  });
});
