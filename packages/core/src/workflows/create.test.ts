import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { createWorkflow, createEventedWorkflow, cloneWorkflow } from './create';
import { cloneWorkflow as cloneEventedWorkflow } from './evented/workflow';
import { createStep, Workflow } from './workflow';

/**
 * Tests for the workflow factory module (create.ts).
 *
 * This module was extracted from workflow.ts to break an ESM init-time cycle.
 * `createWorkflow` returns the base `Workflow` class unless the workflow declares
 * `schedule` while `MASTRA_WORKERS` is set, in which case it uses the evented engine.
 */

const noop = createStep({
  id: 'noop',
  inputSchema: z.object({ v: z.number() }),
  outputSchema: z.object({ v: z.number() }),
  execute: async ({ inputData }) => inputData,
});

describe('createWorkflow', () => {
  it('returns a base Workflow when no schedule is provided', () => {
    const wf = createWorkflow({
      id: 'basic-wf',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    });

    expect(wf).toBeInstanceOf(Workflow);
    expect(wf.id).toBe('basic-wf');
    expect(wf.engineType).toBe('default');
  });

  it('keeps the default engine when schedule is provided and MASTRA_WORKERS is unset', () => {
    vi.stubEnv('MASTRA_WORKERS', '');
    try {
      const wf = createWorkflow({
        id: 'scheduled-wf',
        inputSchema: z.object({ v: z.number() }),
        outputSchema: z.object({ v: z.number() }),
        schedule: { cron: '0 * * * *' },
      });

      expect(wf.id).toBe('scheduled-wf');
      expect(wf.engineType).toBe('default');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns an evented Workflow when schedule is provided and MASTRA_WORKERS is set', () => {
    vi.stubEnv('MASTRA_WORKERS', 'scheduler');
    try {
      const wf = createWorkflow({
        id: 'scheduled-split-wf',
        inputSchema: z.object({ v: z.number() }),
        outputSchema: z.object({ v: z.number() }),
        schedule: { cron: '0 * * * *' },
      });

      expect(wf.engineType).toBe('evented');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('allows chaining .then() and .commit()', () => {
    const wf = createWorkflow({
      id: 'chainable-wf',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop)
      .commit();

    expect(wf.committed).toBe(true);
  });
});

describe('createEventedWorkflow', () => {
  it('always returns an evented Workflow even without schedule', () => {
    const wf = createEventedWorkflow({
      id: 'forced-evented',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    });

    expect(wf.id).toBe('forced-evented');
    expect(wf.engineType).toBe('evented');
  });
});

describe('cloneWorkflow', () => {
  it('creates a clone with a new id but same structure', () => {
    const original = createWorkflow({
      id: 'original-wf',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop)
      .commit();

    const clone = cloneWorkflow(original, { id: 'cloned-wf' });

    expect(clone.id).toBe('cloned-wf');
    expect(clone.committed).toBe(true);
    // Clone should have the same step definitions
    expect(clone.stepDefs).toEqual(original.stepDefs);
  });

  it('clone is independent from the original', () => {
    const original = createWorkflow({
      id: 'orig',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop)
      .commit();

    const clone = cloneWorkflow(original, { id: 'copy' });

    expect(clone.id).not.toBe(original.id);
    expect(clone).not.toBe(original);
  });

  it('clone exposes the same steps and serialized step graph as the original', () => {
    const second = createStep({
      id: 'second',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
      execute: async ({ inputData }) => inputData,
    });
    const original = createWorkflow({
      id: 'orig-graph',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop)
      .then(second)
      .commit();

    const clone = cloneWorkflow(original, { id: 'copy-graph' });

    expect(Object.keys(clone.steps)).toEqual(Object.keys(original.steps));
    expect(clone.serializedStepGraph).toEqual(original.serializedStepGraph);
    expect(clone.serializedStepGraph).toHaveLength(2);
  });

  it('evented clone exposes the same steps and serialized step graph as the original', () => {
    const original = createEventedWorkflow({
      id: 'orig-evented-graph',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop as any)
      .commit();

    const clone = cloneEventedWorkflow(original as any, { id: 'copy-evented-graph' });

    expect(Object.keys(clone.steps)).toEqual(Object.keys(original.steps));
    expect(clone.serializedStepGraph).toEqual(original.serializedStepGraph);
    expect(clone.serializedStepGraph).toHaveLength(1);
  });

  it.each([
    ['default', createWorkflow, cloneWorkflow],
    ['evented', createEventedWorkflow, cloneEventedWorkflow],
  ] as const)('extending a %s clone leaves the original unchanged', (engine, create, clone) => {
    const original = (create as any)({
      id: `orig-extend-${engine}`,
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
    })
      .then(noop as any)
      .commit();

    const copy = (clone as any)(original, { id: `copy-extend-${engine}` }) as any;
    const extra = createStep({
      id: 'extra',
      inputSchema: z.object({ v: z.number() }),
      outputSchema: z.object({ v: z.number() }),
      execute: async ({ inputData }) => inputData,
    });
    copy.then(extra);

    expect(copy.stepGraph).toHaveLength(2);
    expect(copy.serializedStepGraph).toHaveLength(2);
    expect(original.stepGraph).toHaveLength(1);
    expect(original.serializedStepGraph).toHaveLength(1);
    expect(Object.keys(original.steps)).toEqual(['noop']);
  });
});
