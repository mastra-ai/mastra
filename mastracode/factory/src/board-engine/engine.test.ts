import { describe, expect, it, vi } from 'vitest';

import { createBoardRegistry } from '../boards/index.js';
import type { Card, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { DispatcherBoardEngine } from './engine.js';

const ORG = 'org-1';
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';

function engineOn(workItems: Pick<WorkItemsStorage, 'get' | 'listLinked'>) {
  return new DispatcherBoardEngine({
    transitionService: { transition: vi.fn() },
    workItems,
    boards: createBoardRegistry(),
  });
}

async function plannedCard() {
  const storage = (await createFactoryStorageForTests()).workItems;
  const { item } = await storage.upsert({
    orgId: ORG,
    userId: 'user-1',
    factoryProjectId: PROJECT_ID,
    input: { title: 'Fix issue', stages: ['planning'], sessions: {}, metadata: {} },
  });
  return { storage, item };
}

function planningRun(workItemId: string, attempt = 1) {
  return { orgId: ORG, factoryProjectId: PROJECT_ID, workItemId, role: 'work', runKey: 'phase-run', attempt };
}

describe('the default board engine', () => {
  it('answers a run end told again the same, though its card was edited in between', async () => {
    const { storage, item } = await plannedCard();
    const engine = engineOn(storage);
    const run = planningRun(item.id);
    await engine.runStarted(run);

    const told = await engine.runEndedWithoutOutcome(run);
    await storage.update({ orgId: ORG, id: item.id, userId: 'user-1', patch: { metadata: { note: 'Edited' } } });
    const toldAgain = await engine.runEndedWithoutOutcome(run);

    expect([told, toldAgain]).toEqual(['run_again', 'run_again']);
  });

  it("counts nothing for a first attempt's end told late, while the second runs", async () => {
    const { storage, item } = await plannedCard();
    const engine = engineOn(storage);
    await engine.runStarted(planningRun(item.id, 1));
    await engine.runStarted(planningRun(item.id, 2));

    await expect(engine.runEndedWithoutOutcome(planningRun(item.id, 1))).resolves.toBe('finished');
    await expect(engine.runEndedWithoutOutcome(planningRun(item.id, 2))).resolves.toBe('give_up');
  });

  it('forgets the oldest run starts instead of keeping one for every card it ever ran', async () => {
    const { item } = await plannedCard();
    const cardNamed = (id: string): Card => ({ ...item, id });
    const engine = engineOn({ get: async ({ id }) => cardNamed(id), listLinked: async () => [] });

    for (let card = 0; card < 1_000; card++) await engine.runStarted(planningRun(`card-${card}`));
    await engine.runStarted(planningRun('card-0', 2));
    await engine.runStarted(planningRun('card-1000'));

    // The first card ran again since, so the second one's start is the oldest.
    await expect(engine.runEndedWithoutOutcome(planningRun('card-1'))).resolves.toBe('finished');
    await expect(engine.runEndedWithoutOutcome(planningRun('card-0', 2))).resolves.toBe('give_up');
  });
});
