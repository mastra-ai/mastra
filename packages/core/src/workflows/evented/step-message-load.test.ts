import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockStore } from '../../storage/mock';
import { createStep, createWorkflow } from './index';

const schema = z.object({ n: z.number() });

/** Snapshot loads that don't name a storage version, which a store answers by searching every version's table. */
async function unversionedLoads(steps: number) {
  const inc = (id: string) =>
    createStep({
      id,
      inputSchema: schema,
      outputSchema: schema,
      execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
    });
  let builder: any = createWorkflow({
    id: `step-message-load-${steps}`,
    inputSchema: schema,
    outputSchema: schema,
    options: { storageVersion: 1 },
  });
  for (let i = 0; i < steps; i++) builder = builder.then(inc(`inc-${i}`));
  const workflow = builder.commit();

  const storage = new MockStore();
  const store = (await storage.getStore('workflows'))!;
  const load = vi.spyOn(store, 'loadWorkflowSnapshot');
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub: new EventEmitterPubSub() });
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    const result = await run.start({ inputData: { n: 0 } });
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ n: steps });
    return load.mock.calls.filter(([args]) => args.storageVersion === undefined).length;
  } finally {
    await mastra.stopWorkers();
  }
}

describe('evented step message dispatch on storage v1', () => {
  it("loads the run from its event's storage version only", async () => {
    // Each step adds a step.run and a step.end delivery; none of them may search both versions.
    expect(await unversionedLoads(4)).toBe(await unversionedLoads(1));
  });
});
