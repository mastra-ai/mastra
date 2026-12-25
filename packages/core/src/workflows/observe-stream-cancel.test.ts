import { expect, it } from 'vitest';
import { z } from 'zod/v4';
import { createStep, createWorkflow } from './index';

it('observeStream() can be cancelled while a run started with start() is executing', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const step = createStep({
    id: 'wait',
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    execute: async () => {
      await gate;
      return {};
    },
  });
  const workflow = createWorkflow({ id: 'observed', inputSchema: z.object({}), outputSchema: z.object({}) })
    .then(step)
    .commit();
  const run = await workflow.createRun();
  const result = run.start({ inputData: {} });

  try {
    await expect(run.observeStream().cancel()).resolves.toBeUndefined();
    await expect(run.observeStream().cancel('done')).resolves.toBeUndefined();
  } finally {
    release();
  }
  expect((await result).status).toBe('success');
});
