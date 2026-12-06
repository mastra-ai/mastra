import { randomUUID } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { OrchestrationWorker } from '@mastra/core/worker';
import type { OrchestrationWorkerConfig } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ValkeyStreamsPubSub } from './index';

it('redelivers the original successful terminal event beyond the stream delivery cap', async () => {
  const pubsub = new ValkeyStreamsPubSub({
    url: process.env.VALKEY_URL ?? 'valkey://localhost:6381',
    keyPrefix: randomUUID(),
    blockMs: 50,
  });
  const execute = vi.fn(async () => 'done');
  const workflow = createWorkflow({ id: 'terminal', inputSchema: z.string(), outputSchema: z.string() })
    .then(createStep({ id: 'finish', inputSchema: z.string(), outputSchema: z.string(), execute }))
    .commit();
  let attempts = 0;
  const onWorkflowTerminal = vi.fn<NonNullable<OrchestrationWorkerConfig['onWorkflowTerminal']>>(async () => {
    if (++attempts <= 5) throw new Error('receipt store unavailable');
  });
  const mastra = new Mastra({
    workflows: { workflow },
    storage: new InMemoryStore(),
    pubsub,
    workers: [new OrchestrationWorker({ onWorkflowTerminal })],
    logger: false,
  });
  try {
    await mastra.startWorkers();
    const run = await mastra.getWorkflow('workflow').createRun();
    const result = run.start({ inputData: 'start' });
    await vi.waitFor(() => expect(onWorkflowTerminal).toHaveBeenCalledTimes(6), { timeout: 5_000 });
    expect(await result).toMatchObject({ status: 'success', result: 'done' });
    expect(execute).toHaveBeenCalledTimes(1);
    for (const [event] of onWorkflowTerminal.mock.calls) {
      expect(event).toMatchObject({ type: 'workflow.end', runId: run.runId });
    }
  } finally {
    await mastra.stopWorkers();
    await pubsub.close();
  }
});
