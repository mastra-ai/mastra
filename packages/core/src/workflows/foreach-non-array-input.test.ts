import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createWorkflow as createDefaultWorkflow } from './create';
import { createWorkflow as createEventedWorkflow } from './evented';
import { createStep } from './workflow';

describe.each([
  ['default', createDefaultWorkflow],
  ['evented', createEventedWorkflow],
] as const)('foreach over a value that is not an array (%s engine)', (_engine, createWorkflow) => {
  async function runForeachOver(value: unknown) {
    const execute = vi.fn(async ({ inputData }: { inputData: unknown }) => inputData);
    const produce = createStep({
      id: 'produce',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async () => value,
    });
    const item = createStep({ id: 'item', inputSchema: z.any(), outputSchema: z.any(), execute });
    const workflow = (createWorkflow as typeof createDefaultWorkflow)({
      id: 'foreach-non-array',
      inputSchema: z.any(),
      outputSchema: z.any(),
    })
      .then(produce)
      .foreach(item)
      .commit();
    const mastra = new Mastra({
      logger: false,
      storage: new MockStore(),
      workflows: { 'foreach-non-array': workflow },
    });
    await mastra.startWorkers();
    try {
      const run = await workflow.createRun();
      const result = await run.start({ inputData: {} });
      const stored = await workflow.getWorkflowRunById(run.runId);
      return { result, stored, execute };
    } finally {
      await mastra.stopWorkers();
    }
  }

  it.each([
    ['an object', { a: 1 }],
    ['a number', 5],
  ])('finishes with no items for %s', async (_name, value) => {
    const { result, stored, execute } = await runForeachOver(value);

    expect(result).toMatchObject({ status: 'success', result: [] });
    expect(stored?.status).toBe('success');
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('fails the run for %s', async value => {
    const { result, stored, execute } = await runForeachOver(value);

    expect(result.status).toBe('failed');
    expect((result as { error: Error }).error.message).toContain(
      `.foreach() needs an array, but the previous step returned ${value}`,
    );
    expect(stored?.status).toBe('failed');
    expect(execute).not.toHaveBeenCalled();
  });
});
