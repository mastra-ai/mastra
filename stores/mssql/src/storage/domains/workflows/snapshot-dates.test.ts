import type { WorkflowsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('WorkflowsMSSQL.persistWorkflowSnapshot dates', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let workflows: WorkflowsStorage;
  const created = new Date('2026-01-01T00:00:00.000Z');
  const updated = new Date('2026-01-02T00:00:00.000Z');

  beforeAll(async () => {
    db = await createTestDatabase('snapshot_dates');
    const store = db.openStore();
    await store.init();
    workflows = (await store.getStore('workflows'))!;
  });

  afterAll(async () => {
    await db?.drop();
  });

  const persist = (runId: string, dates: { createdAt?: Date; updatedAt?: Date }) =>
    workflows.persistWorkflowSnapshot({
      workflowName: 'dates',
      runId,
      snapshot: { runId, status: 'running', context: {} } as any,
      ...dates,
    });
  const read = async (runId: string) => {
    const run = await workflows.getWorkflowRunById({ workflowName: 'dates', runId });
    return { createdAt: new Date(run!.createdAt), updatedAt: new Date(run!.updatedAt) };
  };

  it('stores the dates it is given', async () => {
    await persist('given', { createdAt: created, updatedAt: updated });

    expect(await read('given')).toEqual({ createdAt: created, updatedAt: updated });
  });

  it('keeps the first createdAt and stores the given updatedAt when the run is saved again', async () => {
    await persist('again', { createdAt: created, updatedAt: created });
    await persist('again', { createdAt: updated, updatedAt: updated });

    expect(await read('again')).toEqual({ createdAt: created, updatedAt: updated });
  });

  it('uses the current time when it is given none', async () => {
    const before = Date.now();
    await persist('none', {});

    const { createdAt, updatedAt } = await read('none');
    expect(createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(updatedAt).toEqual(createdAt);
  });
});
