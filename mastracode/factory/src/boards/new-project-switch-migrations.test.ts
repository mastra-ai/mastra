import { randomUUID } from 'node:crypto';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { expect, it, onTestFinished } from 'vitest';

import type { StoredBoardInput } from '../storage/domains/boards/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import { BoardWrites } from './board-writes.js';
import { occupiedPhasesOf, ProjectBoardCache } from './project-boards.js';
import { createBoardRegistry } from './registry.js';
import { BOARD_MIGRATIONS } from './work-migrations.js';

/** An app's board with a self-review phase that Building's outcomes and exit tool name. */
const shipBoard = (outcomes: { key: string; label: string; to: string }[]): StoredBoardInput => ({
  key: 'ship',
  name: 'Ship',
  phases: [
    { key: 'intake', name: 'Intake', kind: 'resting', nextPhases: ['execute'] },
    {
      key: 'execute',
      name: 'Building',
      kind: 'working',
      runner: { context: 'work' },
      exitTool: { id: 'submit_build', approved: 'self-review' },
      outcomes,
      nextPhases: ['self-review', 'pr-review', 'done'],
    },
    {
      key: 'self-review',
      name: 'Self-review',
      kind: 'working',
      runner: { context: 'review' },
      tools: ['source_control_create_change_request'],
      nextPhases: ['execute', 'pr-review'],
    },
    {
      key: 'pr-review',
      name: 'Review',
      kind: 'working',
      runner: { context: 'review' },
      nextPhases: ['execute', 'done'],
    },
    { key: 'done', name: 'Done', kind: 'terminal' },
  ],
});
const TO_SELF_REVIEW = { key: 'self-review', label: 'Ready for self-review', to: 'self-review' };
const TO_REVIEW = { key: 'open-pr', label: 'Pull request opened', to: 'pr-review' };
const TO_DONE = { key: 'nothing', label: 'Nothing to change', to: 'done' };

async function setup() {
  const storage = new LibSQLFactoryStorage({ id: `new-project-${randomUUID()}`, url: ':memory:' });
  onTestFinished(() => storage.close());
  const seed = await createFactoryStorageForTests(storage);
  const project = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Acme' } });
  const scope = { orgId: 'org-1', factoryProjectId: project.id };
  const cache = () =>
    new ProjectBoardCache({
      codeRegistry: createBoardRegistry(),
      storage: seed.boards,
      projects: seed.projects,
      occupiedPhases: occupiedPhasesOf(seed.workItems),
      warn: () => {},
    });
  return { ...seed, scope, cache, project };
}

it("keeps an app board's self-review phase in a new project (#33096)", async () => {
  const { boards, cache, scope } = await setup();
  const creating = cache();
  creating.rememberBoardForAllProjects(shipBoard([TO_SELF_REVIEW, TO_DONE]));

  const created = await creating.seedNewProject(scope);

  expect(created.registry.get('ship')?.phases).toHaveProperty('self-review');
  const execute = (await boards.get(scope, 'ship'))!.phases.find(phase => phase.key === 'execute')!;
  expect(execute.outcomes).toEqual([TO_SELF_REVIEW, TO_DONE]);
  expect(execute.exitTool?.approved).toBe('self-review');
  // Another process, without the app board remembered, leaves it alone too.
  expect((await cache().load(scope)).get('ship')?.phases).toHaveProperty('self-review');
});

it.each([
  [
    'sends its outcomes to the pull request review',
    [TO_SELF_REVIEW, TO_DONE],
    [{ ...TO_SELF_REVIEW, to: 'pr-review' }, TO_DONE],
    'self-review',
  ],
  ['drops an outcome another one already covers', [TO_SELF_REVIEW, TO_REVIEW], [TO_REVIEW], 'open-pr'],
])('removing self-review from an older project %s (#33096)', async (_name, before, after, approved) => {
  const { boards, cache, scope } = await setup();
  await boards.seedBoards(scope, [shipBoard(before)]);

  const registry = await cache().load(scope);

  const execute = (await boards.get(scope, 'ship'))!.phases.find(phase => phase.key === 'execute')!;
  expect(execute.nextPhases).toEqual(['pr-review', 'done']);
  expect(execute.outcomes).toEqual(after);
  expect(execute.exitTool?.approved).toBe(approved);
  expect(registry.get('ship')?.phases).not.toHaveProperty('self-review');
});

it('replaces a stored board that no longer compiles (#33096)', async () => {
  const { boards, cache, scope, storage, workItems } = await setup();
  const projectBoards = cache();
  await boards.seedBoards(scope, [shipBoard([TO_DONE])]);
  await boards.applyBoardMigrations(
    scope,
    BOARD_MIGRATIONS.map(migration => ({ ...migration, migrate: () => undefined })),
    async () => ({
      retiredSettings: null,
      occupiedPhases: null,
      codePhases: () => undefined,
      warn: () => {},
    }),
  );
  const { key: _key, ...definition } = shipBoard([TO_SELF_REVIEW, TO_DONE]);
  const writes = new BoardWrites({ storage: boards, boards: projectBoards, workItems });
  const writer = { id: 'user-1', audit: async () => {} };
  const first = await writes.replace(scope, 'ship', definition, {
    expectedRevision: (await boards.get(scope, 'ship'))!.revision,
    writer,
  });
  // The row the migration used to leave: Building's outcome names a phase it can't move to.
  await storage.ops.updateMany(
    'factory_board_phases',
    { org_id: scope.orgId, factory_project_id: scope.factoryProjectId, board_key: 'ship', phase_key: 'execute' },
    { next_phases: ['pr-review', 'done'] },
  );
  expect((await cache().load(scope)).get('ship')).toBeUndefined();

  const { written } = await writes.replace(scope, 'ship', definition, {
    expectedRevision: first.row.revision,
    writer,
  });

  expect(written).toBe(true);
  expect((await cache().load(scope)).get('ship')?.phases).toHaveProperty('self-review');
});
