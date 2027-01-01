import { randomUUID } from 'node:crypto';
import { createSampleWorkflowSnapshot } from '@internal/storage-test-utils';
import { expect, it } from 'vitest';
import { useStoreDatabase } from '../../test-utils';

const { open } = await useStoreDatabase('run_guards');

// At MySQL's default isolation level, two of these could each lock the gap the other inserts into.
it('saves the first snapshot of many claimed runs at once', async () => {
  const stores = [open('run-guards-a'), open('run-guards-b')];
  for (const store of stores) await store.init();
  const [workflows, peer] = await Promise.all(stores.map(async store => (await store.getStore('workflows'))!));
  const runs = await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      const runId = randomUUID();
      const { record } = await workflows!.claimRunOwnership({ runId, ownerId: 'a', leaseMs: 30_000 });
      return { runId, fence: { runId, generation: record!.generation, ownerId: 'a' }, index };
    }),
  );
  const saved = await Promise.all(
    runs.map(({ runId, fence, index }) =>
      (index % 2 ? workflows : peer)!.persistWorkflowSnapshot({
        workflowName: 'report',
        runId,
        snapshot: { ...createSampleWorkflowSnapshot('running').snapshot, runId },
        expectedStatus: 'running',
        fence,
      }),
    ),
  );
  expect(saved).toEqual(runs.map(() => true));
});
