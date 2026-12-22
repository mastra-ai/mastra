import { describe, expect, it } from 'vitest';

import { boardRegistryOf, defineBoard } from '../boards/index.js';
import { createFactoryStorageForTests, isolatedPostgresSchemaForTests } from '../storage/test-utils.js';
import { FactoryDecisionDispatcher } from './dispatcher.js';
import { FactoryTransitionService } from './transition-service.js';

const scope = { orgId: 'org-1', factoryProjectId: '11111111-2222-4333-8444-555555555555' };

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

async function setup(backend?: Parameters<typeof createFactoryStorageForTests>[0]) {
  const { workItems: storage } = await createFactoryStorageForTests(backend);
  const boards = boardRegistryOf([
    defineBoard({
      id: 'research',
      name: 'Research',
      initialPhase: 'inbox',
      phases: {
        inbox: { name: 'Inbox', kind: 'resting', nextPhases: ['plan', 'test'] },
        plan: { name: 'Plan', kind: 'working', nextPhases: ['waiting', 'done'] },
        waiting: { name: 'Waiting', kind: 'resting', nextPhases: ['plan', 'done'], resumeOnChild: 'plan' },
        test: { name: 'Test', kind: 'working', nextPhases: ['done', 'rejected'] },
        done: { name: 'Done', kind: 'terminal' },
        rejected: { name: 'Rejected', kind: 'terminal' },
      },
    }),
  ]);
  const service = new FactoryTransitionService({ storage, boards, configVersion: 'resume-on-child' });
  const dispatcher = new FactoryDecisionDispatcher({
    storage,
    boards,
    transitionService: service,
    controller: { getSession: async () => undefined, listActiveThreadRuns: () => [] } as never,
  });
  const card = async (title: string, stage: string, parentWorkItemId?: string) =>
    (
      await storage.upsert({
        ...scope,
        userId: 'user-1',
        input: { board: 'research', title, stages: [stage], sessions: {}, metadata: {}, parentWorkItemId },
      })
    ).item;
  let moves = 0;
  const move = async (id: string, stage: string, identity = `move-${++moves}`) => {
    // Phase visits are ordered by millisecond timestamps.
    await new Promise(resolve => setTimeout(resolve, 3));
    const current = (await storage.get({ orgId: scope.orgId, id }))!;
    const result = await service.transition({
      ...scope,
      workItemId: id,
      board: 'research',
      stage,
      expectedRevision: current.revision,
      actor: { type: 'system', id: 'test' },
      ingress: { type: 'human', identity },
      cause: 'test',
    });
    expect(result).toMatchObject({ status: 'accepted' });
  };
  const resumes = async () =>
    (await storage.listDeferredDecisions(scope.orgId, scope.factoryProjectId)).filter(
      record => record.decision.type === 'transition',
    );
  const dispatch = async () => {
    for (let pass = 0; pass < 3; pass++) await dispatcher.runOnce();
  };
  const stageOf = async (id: string) => (await storage.get({ orgId: scope.orgId, id }))!.stages;
  return { card, move, resumes, dispatch, stageOf };
}

describe('resumeOnChild', () => {
  it.each(['done', 'rejected'])('sends a waiting parent back to work when a child reaches %s', async end => {
    const h = await setup();
    const parent = await h.card('Goal', 'plan');
    const child = await h.card('Idea', 'test', parent.id);
    await h.move(parent.id, 'waiting');
    expect(await h.resumes()).toEqual([]);

    await h.move(child.id, end);
    expect(await h.resumes()).toMatchObject([{ workItemId: parent.id, causalChain: [] }]);
    await h.dispatch();
    expect(await h.stageOf(parent.id)).toEqual(['plan']);
  });

  it('resumes once when several children finish together', async () => {
    const h = await setup();
    const parent = await h.card('Goal', 'plan');
    const children = [await h.card('A', 'test', parent.id), await h.card('B', 'test', parent.id)];
    await h.move(parent.id, 'waiting');
    await Promise.all(children.map(child => h.move(child.id, 'done')));
    await h.dispatch();
    expect(await h.stageOf(parent.id)).toEqual(['plan']);

    // Both results predate this Plan visit, so waiting again really waits.
    await h.move(parent.id, 'waiting');
    await h.dispatch();
    expect(await h.stageOf(parent.id)).toEqual(['waiting']);
  });

  it('does not lose a child that finished while the parent was still working', async () => {
    const h = await setup();
    const parent = await h.card('Goal', 'inbox');
    const child = await h.card('Idea', 'test', parent.id);
    await h.move(parent.id, 'plan');
    await h.move(child.id, 'done');
    await h.dispatch();
    expect(await h.resumes()).toEqual([]);

    await h.move(parent.id, 'waiting');
    await h.dispatch();
    expect(await h.stageOf(parent.id)).toEqual(['plan']);
  });

  it('leaves the parent alone when someone moved it on before the resume ran', async () => {
    const h = await setup();
    const parent = await h.card('Goal', 'plan');
    const child = await h.card('Idea', 'test', parent.id);
    await h.move(parent.id, 'waiting');
    await h.move(child.id, 'done');
    await h.move(parent.id, 'done');
    await h.dispatch();
    expect(await h.stageOf(parent.id)).toEqual(['done']);
    expect(await h.resumes()).toMatchObject([{ status: 'succeeded' }]);
  });

  it.runIf(postgresUrl)('resumes a parent that starts waiting at the same moment its child finishes', async () => {
    const { PgFactoryStorage } = await import('@mastra/pg');
    const connectionString = await isolatedPostgresSchemaForTests(postgresUrl!);
    const h = await setup(new PgFactoryStorage({ id: 'resume-on-child', connectionString }));
    for (let round = 0; round < 20; round++) {
      const parent = await h.card(`Goal ${round}`, 'plan');
      const child = await h.card(`Idea ${round}`, 'test', parent.id);
      await Promise.all([h.move(parent.id, 'waiting'), h.move(child.id, 'done')]);
      expect((await h.resumes()).filter(record => record.workItemId === parent.id)).toHaveLength(1);
    }
  });

  it('ignores unrelated cards', async () => {
    const h = await setup();
    const parent = await h.card('Goal', 'plan');
    const other = await h.card('Other', 'test');
    await h.move(parent.id, 'waiting');
    await h.move(other.id, 'done');
    expect(await h.resumes()).toEqual([]);
  });

  it('must name a working next phase, and only on a resting phase', () => {
    const board = (waiting: object) => () =>
      defineBoard({
        id: 'b',
        name: 'B',
        initialPhase: 'waiting',
        phases: {
          waiting: { name: 'Waiting', ...waiting } as never,
          plan: { name: 'Plan', kind: 'working' },
          done: { name: 'Done', kind: 'terminal' },
        },
      });
    const refused = /must be a working phase in its nextPhases/;
    expect(board({ kind: 'resting', nextPhases: ['done'], resumeOnChild: 'plan' })).toThrow(refused);
    expect(board({ kind: 'resting', nextPhases: ['done'], resumeOnChild: 'done' })).toThrow(refused);
    expect(board({ kind: 'working', nextPhases: ['plan'], resumeOnChild: 'plan' })).toThrow(
      'is working and cannot declare resumeOnChild',
    );
  });
});
