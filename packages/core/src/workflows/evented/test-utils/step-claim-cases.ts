/**
 * Shared cases for the store writes an evented storage v2 leaf step makes when its `step.run` is
 * handled: the "step running" write carries the run's header claim, so the claim is not a write of
 * its own. Run them against each storage: stores with workflow step guards take the guarded write.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import type { MastraStorage } from '../../../storage';
import { createStep, createWorkflow } from '..';

const Num = z.object({ n: z.number() });

/** The fenced writes a storage v2 run of `steps` chained steps makes, by store method. */
async function writesFor(storage: MastraStorage, steps: number) {
  const inc = (id: string) =>
    createStep({
      id,
      inputSchema: Num,
      outputSchema: Num,
      execute: async ({ inputData }) => ({ n: inputData.n + 1 }),
    });
  let builder: any = createWorkflow({
    id: `step-claim-${steps}`,
    inputSchema: Num,
    outputSchema: Num,
    options: { storageVersion: 2 },
  });
  for (let i = 0; i < steps; i++) builder = builder.then(inc(`inc-${i}`));
  const workflow = builder.commit();

  const store = (await storage.getStore('workflows'))!;
  const methods = [
    'appendWorkflowRunEntries',
    'updateWorkflowRunHeader',
    'writeWorkflowRunCheckpoint',
    'mergeWorkflowRunStepResult',
  ] as const;
  const spies = methods.map(method => vi.spyOn(store, method));
  // `vi.spyOn` hands back the spy already installed, typed for this method alone.
  const appends = vi.spyOn(store, 'appendWorkflowRunEntries');
  const mastra = new Mastra({ logger: false, storage, workflows: { wf: workflow }, pubsub: new EventEmitterPubSub() });
  await mastra.startWorkers();
  try {
    const run = await workflow.createRun();
    const result = await run.start({ inputData: { n: 0 } });
    expect(result.status).toBe('success');
    expect(result.result).toEqual({ n: steps });
    const claims = appends.mock.calls.filter(([args]) => args.headerPatch);
    return {
      ...Object.fromEntries(methods.map((method, i) => [method, spies[i]!.mock.calls.length])),
      claimsInAppend: claims.length,
      guardedClaims: claims.filter(([args]) => args.startGuard).length,
    } as Record<(typeof methods)[number] | 'claimsInAppend' | 'guardedClaims', number>;
  } finally {
    await mastra.stopWorkers();
    spies.forEach(spy => spy.mockRestore());
  }
}

export function describeStepClaimCases({
  getStorage,
  stepGuards,
}: {
  getStorage: () => MastraStorage;
  stepGuards: boolean;
}) {
  describe('evented storage v2 leaf step writes', () => {
    it('claims the run in the step running write, adding no header write per step', async () => {
      const one = await writesFor(getStorage(), 1);
      const four = await writesFor(getStorage(), 4);
      const extra = (method: keyof typeof one) => (four[method] - one[method]) / 3;

      // Per step: the running write (with the claim) and the result write. The claim used to be
      // an `updateWorkflowRunHeader` of its own.
      expect(extra('updateWorkflowRunHeader')).toBe(0);
      expect(extra('appendWorkflowRunEntries')).toBe(2);
      expect(extra('claimsInAppend')).toBe(1);
      expect(extra('guardedClaims')).toBe(stepGuards ? 1 : 0);
    });
  });
}
