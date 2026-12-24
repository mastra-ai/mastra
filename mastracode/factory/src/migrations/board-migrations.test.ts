import { randomUUID } from 'node:crypto';

import type { FactoryStorage } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { defineBoard } from '../boards/define-board.js';
import { NEW_PROJECT_SEED_ACTOR, occupiedPhasesOf, ProjectBoardCache } from '../boards/project-boards.js';
import { createBoardRegistry } from '../boards/registry.js';
import { reviewBoard } from '../boards/review.js';
import { boardDefinitionOf } from '../boards/stored-board.js';
import { BOARD_MIGRATIONS, SELF_REVIEW_MIGRATION, withReviewOutcomes } from '../boards/work-migrations.js';
import { workSeedWithTriage } from '../boards/work-seeds.js';
import type { StoredBoardInput, StoredBoardScope } from '../storage/domains/boards/base.js';
import {
  createLegacyCardTablesForTests,
  createSharedFactoryDatabaseForTests,
  demoteCardsToLegacyForTests,
} from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { boardMigration } from './board-migration.js';
import type { FactoryDataMigration, FactoryMigration } from './define.js';
import { CONTROL_MIGRATION_ID, FACTORY_MIGRATIONS_SCHEMA, projectScopeKey } from './journal.js';
import type { MigrationScopeRow } from './journal.js';
import { FACTORY_MIGRATIONS } from './registry.js';
import { runMigrations } from './runner.js';
import type { RunMigrationsOptions } from './runner.js';

/** The Work board Factory stored in projects before phases had runners (#29317): every migration has work here. */
const OLD_WORK: StoredBoardInput = {
  key: 'work',
  name: 'Work',
  phases: [
    {
      key: 'intake',
      name: 'Intake',
      kind: 'resting',
      nextPhases: ['triage', 'planning', 'pr-review', 'done', 'canceled'],
    },
    {
      key: 'triage',
      name: 'Triage',
      kind: 'working',
      nextPhases: ['intake', 'planning', 'done', 'canceled'],
      runner: { context: 'triage' },
    },
    {
      key: 'planning',
      name: 'Planning',
      kind: 'working',
      nextPhases: ['execute', 'triage', 'intake', 'done', 'canceled'],
      runner: { context: 'work' },
      exitTool: { id: 'submit_plan', autoApprove: false },
    },
    {
      key: 'execute',
      name: 'Building',
      kind: 'working',
      nextPhases: ['review', 'planning', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    {
      key: 'review',
      name: 'Review',
      kind: 'working',
      nextPhases: ['execute', 'intake', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    {
      key: 'pr-review',
      name: 'PR review',
      kind: 'working',
      nextPhases: ['intake', 'done', 'canceled'],
      runner: { context: 'work' },
    },
    { key: 'done', name: 'Done', kind: 'terminal', nextPhases: ['pr-review'] },
    { key: 'canceled', name: 'Canceled', kind: 'terminal', nextPhases: ['intake', 'pr-review'] },
  ],
};

/** An app's board it wrote into the project before Factory stored any. */
const DOCS: StoredBoardInput = {
  key: 'docs',
  name: 'Docs',
  phases: [
    { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['writing'] },
    { key: 'writing', name: 'Writing', kind: 'working', runner: { context: 'work' }, nextPhases: ['published'] },
    { key: 'published', name: 'Published', kind: 'terminal' },
  ],
};

/** The retired Review board as an earlier release seeded it. */
const REVIEW_SEED: StoredBoardInput = boardDefinitionOf(reviewBoard);
const REVIEW_OPEN = REVIEW_SEED.phases.find(phase => phase.kind !== 'terminal')!.key;

const KEYS = BOARD_MIGRATIONS.map(migration => migration.key);
const VERSIONS = 'factory_board_definition_versions';

interface ProjectSetup {
  org: string;
  /** The retired project switches, as the settings page last wrote them. */
  switches?: { auto_run_enabled?: boolean; self_review_enabled?: boolean };
  boards?: StoredBoardInput[];
  /** Overrides the version row's `seeded_boards`; null is a project stored before the list. */
  seeded?: string[] | null;
  /** Phases that hold a card: Work's by key, another board's as `board:phase`. */
  cards?: string[];
}

interface Project {
  name: string;
  scope: StoredBoardScope;
  cardIds: string[];
}

function whereOf(scope: StoredBoardScope) {
  return { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
}

/** Pre-migration projects as the release before this one left them: Factory boots never loaded them since. */
async function seedProjects(seed: FactoryStorageTestSeed, setups: Record<string, ProjectSetup>) {
  const projects: Record<string, Project> = {};
  for (const [name, setup] of Object.entries(setups)) {
    const project = await seed.projects.create({ orgId: setup.org, userId: 'user-1', input: { name } });
    const scope = { orgId: setup.org, factoryProjectId: project.id };
    if (setup.switches) await seed.storage.ops.updateMany('factory_projects', { id: project.id }, setup.switches);
    if (setup.boards?.length) await seed.boards.seedBoards(scope, setup.boards);
    if (setup.seeded !== undefined) {
      await seed.storage.ops.updateMany(VERSIONS, whereOf(scope), { seeded_boards: setup.seeded });
    }
    const cardIds: string[] = [];
    for (const placement of setup.cards ?? []) {
      const [board, stage] = placement.includes(':') ? placement.split(':') : ['work', placement];
      const { item } = await seed.workItems.upsert({
        orgId: setup.org,
        userId: 'user-1',
        factoryProjectId: project.id,
        input: {
          board,
          externalSource: { integrationId: 'github', type: 'issue', externalId: `github-issue:${randomUUID()}` },
          title: 'Fix issue',
          stages: [stage!],
          sessions: {},
          metadata: {},
        },
      });
      cardIds.push(item.id);
    }
    projects[name] = { name, scope, cardIds };
  }
  return projects;
}

/** A Factory process loading the project, wired as MastraFactory wires its board cache. */
function load(seed: FactoryStorageTestSeed, scope: StoredBoardScope, warn: (message: string) => void = () => {}) {
  return new ProjectBoardCache({
    codeRegistry: createBoardRegistry(),
    storage: seed.boards,
    projects: seed.projects,
    occupiedPhases: occupiedPhasesOf(seed.workItems),
    warn,
  }).load(scope);
}

function apply(
  storage: FactoryStorage,
  options: Partial<RunMigrationsOptions> & { migrations?: readonly FactoryMigration[] } = {},
) {
  return runMigrations({ storage, migrations: FACTORY_MIGRATIONS, mode: 'apply', owner: 'runner-a', ...options });
}

async function sql(storage: FactoryStorage, text: string): Promise<void> {
  const database = storage.authDatabase!();
  if (database.dialect === 'postgres') {
    await (database.pool as { query: (q: string) => Promise<unknown> }).query(text);
  } else {
    await (database.client as { execute: (q: string) => Promise<unknown> }).execute(text);
  }
}

/** Stored rows without ids, timestamps or the project they belong to, so two stores compare. */
function strip(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([column]) =>
        column !== 'id' && column !== 'org_id' && column !== 'factory_project_id' && !column.endsWith('_at'),
    ),
  );
}

function sorted(rows: Record<string, unknown>[]) {
  return rows.map(strip).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** The project's stored boards, phases and applied migration keys. */
async function stored(storage: FactoryStorage, scope: StoredBoardScope) {
  const where = whereOf(scope);
  const version = await storage.ops.findOne<{ applied_migrations: string[] | null }>(VERSIONS, where);
  return {
    boards: sorted(await storage.ops.findMany('factory_boards', where)),
    phases: sorted(await storage.ops.findMany('factory_board_phases', where)),
    applied: version?.applied_migrations ?? null,
  };
}

async function journal(storage: FactoryStorage, scope: StoredBoardScope) {
  const rows = await storage.ops.findMany<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
    scope_key: projectScopeKey(scope.orgId, scope.factoryProjectId),
  });
  return Object.fromEntries(
    rows
      .sort((a, b) => a.migration_id.localeCompare(b.migration_id))
      .map(row => [row.migration_id, { status: row.status, error: row.error }]),
  );
}

const ALL_DONE = Object.fromEntries(FACTORY_MIGRATIONS.map(({ id }) => [id, { status: 'done', error: null }]));

async function workPhases(storage: FactoryStorage, scope: StoredBoardScope): Promise<string[]> {
  const rows = await storage.ops.findMany<{ phase_key: string }>('factory_board_phases', {
    ...whereOf(scope),
    board_key: 'work',
  });
  return rows.map(row => row.phase_key).sort();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

/** An app board with a self-review phase, stored as the release before left it. */
const SHIP: StoredBoardInput = (() => {
  const phases: StoredBoardInput['phases'] = [
    { key: 'inbox', name: 'Inbox', kind: 'resting', nextPhases: ['build'] },
    { key: 'build', name: 'Build', kind: 'working', runner: { context: 'work' }, nextPhases: ['check', 'pr'] },
    {
      key: 'check',
      name: 'Check',
      kind: 'working',
      runner: { skill: 'factory-self-review', context: 'review' },
      tools: ['factory_record_review_verdict'],
      nextPhases: ['build', 'pr'],
    },
    {
      key: 'pr',
      name: 'Pull request',
      kind: 'working',
      runner: { skill: 'factory-review', context: 'review' },
      tools: ['factory_review_source', 'factory_record_review_verdict'],
      nextPhases: ['build', 'shipped'],
    },
    { key: 'shipped', name: 'Shipped', kind: 'terminal' },
  ];
  return { key: 'ship', name: 'Ship', phases: withReviewOutcomes(phases) ?? phases };
})();

/** The app declaring {@link SHIP} in code, self-review phase included. */
const SHIP_IN_CODE = defineBoard({
  id: 'ship',
  name: SHIP.name,
  initialPhase: 'inbox',
  phases: Object.fromEntries(SHIP.phases.map(({ key, ...phase }) => [key, phase])),
} as Parameters<typeof defineBoard>[0]);

async function shipPhases(storage: FactoryStorage, scope: StoredBoardScope): Promise<string[]> {
  const rows = await storage.ops.findMany<{ phase_key: string }>('factory_board_phases', {
    ...whereOf(scope),
    board_key: 'ship',
  });
  return rows.map(row => row.phase_key).sort();
}

/** Projects across two orgs, as the board migrations meet them in a store from the release before. */
const PRE_MIGRATION: Record<string, ProjectSetup> = {
  // Self-review off, with a card in Work's self-review phase: that phase stays, with a warning.
  held: { org: 'org-a', boards: [OLD_WORK], cards: ['review'] },
  // Both switches on: every phase starts on its own, and self-review stays.
  automatic: { org: 'org-b', boards: [OLD_WORK], switches: { auto_run_enabled: true, self_review_enabled: true } },
  // Stored before Factory recorded which boards it seeded; never loaded by a Factory since.
  dormant: { org: 'org-b', boards: [OLD_WORK], seeded: null },
  // Still holds an open card on the retired Review board an earlier release seeded.
  reviewing: { org: 'org-b', boards: [OLD_WORK, REVIEW_SEED], cards: [`review:${REVIEW_OPEN}`] },
  // An app wrote Work, and its own board, before Factory stored any: one-board migrations leave Work alone.
  appFirst: { org: 'org-a', boards: [OLD_WORK, DOCS], seeded: [] },
};

describe('board-format migrations on the numbered runner', { timeout: 60_000 }, () => {
  it('rewrites every project as its first load would, dormant ones and other orgs included', async () => {
    const loaded = await (await createSharedFactoryDatabaseForTests()).connect('twin-load');
    const migrated = await (await createSharedFactoryDatabaseForTests()).connect('twin-migrate');
    const viaLoad = await seedProjects(loaded, PRE_MIGRATION);
    const viaRunner = await seedProjects(migrated, PRE_MIGRATION);
    const before = await stored(migrated.storage, viaRunner.held!.scope);

    const loadWarnings: string[] = [];
    for (const project of Object.values(viaLoad))
      await load(loaded, project.scope, message => loadWarnings.push(message));
    const report = await apply(migrated.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    for (const name of Object.keys(PRE_MIGRATION)) {
      const expected = await stored(loaded.storage, viaLoad[name]!.scope);
      expect(expected.applied, name).toEqual(KEYS);
      expect(await stored(migrated.storage, viaRunner[name]!.scope), name).toEqual(expected);
    }
    // Real rewrites, not a no-op twin: the stored boards changed.
    expect((await stored(migrated.storage, viaRunner.held!.scope)).phases).not.toEqual(before.phases);
    // The warning the load path logs is on the project's journal row, and the scope is still done.
    const held = await journal(migrated.storage, viaRunner.held!.scope);
    expect(loadWarnings.some(message => message.includes('keeps its self-review phase "review"'))).toBe(true);
    expect(held['0002_self_review_switch']).toEqual({
      status: 'done',
      error: expect.stringContaining('keeps its self-review phase "review": cards sit in it'),
    });
    for (const project of Object.values(viaRunner)) {
      expect(Object.values(await journal(migrated.storage, project.scope)).map(row => row.status)).toEqual(
        FACTORY_MIGRATIONS.map(() => 'done'),
      );
    }
  });

  it("keeps a later Work-only migration off an app's Work in a project created with it, and runs it on Factory's", async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('app-work');
    const creating = new ProjectBoardCache({
      codeRegistry: createBoardRegistry(),
      storage: seed.boards,
      projects: seed.projects,
      warn: () => {},
    });
    const created = async (name: string) => {
      const project = await seed.projects.create({ orgId: 'org-a', userId: 'user-1', input: { name } });
      const scope = { orgId: 'org-a', factoryProjectId: project.id };
      await creating.seedNewProject(scope);
      return scope;
    };
    const factoryScope = await created('Factory Work');
    creating.rememberBoardForAllProjects({ ...workSeedWithTriage(), name: 'Ship work' });
    const appScope = await created('App Work');
    // Seeding records the key either way; only the board says whose it is.
    expect(await seed.boards.seededBoardKeys(appScope)).toContain('work');
    expect(await seed.boards.seededBoardKeys(factoryScope)).toContain('work');
    // The next release's migration of Work.
    const next = boardMigration(
      '0008_next_work',
      {
        key: 'next-work-v1',
        boardKey: 'work',
        migrate: board => ({
          board: {
            name: `${board.name}, migrated`,
            description: board.description,
            phases: board.phases.map(({ position: _position, ...phase }) => phase),
          },
          filled: ['name'],
        }),
      },
      FACTORY_MIGRATIONS.at(-1)!.id,
    );
    const before = await stored(seed.storage, appScope);

    const report = await apply(seed.storage, { migrations: [...FACTORY_MIGRATIONS, next] });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    for (const scope of [appScope, factoryScope]) {
      expect((await journal(seed.storage, scope))['0008_next_work']).toEqual({ status: 'done', error: null });
      expect((await stored(seed.storage, scope)).applied).toContain('next-work-v1');
    }
    const after = await stored(seed.storage, appScope);
    expect(after.boards).toEqual(before.boards);
    expect(after.phases).toEqual(before.phases);
    expect((await seed.boards.get(factoryScope, 'work'))!.name).toBe(`${workSeedWithTriage().name}, migrated`);
  });

  it("rewrites a Work an app stored before boards carried its mark exactly as a server's start would", async () => {
    // The seed path before the mark stored an app's Work under the same creator as Factory's own.
    const setup = { app: { org: 'org-a', boards: [{ ...OLD_WORK, name: 'Ship work' }], seeded: ['work'] } };
    const loaded = await (await createSharedFactoryDatabaseForTests()).connect('unmarked-load');
    const migrated = await (await createSharedFactoryDatabaseForTests()).connect('unmarked-migrate');
    const viaLoad = (await seedProjects(loaded, setup)).app!;
    const viaRunner = (await seedProjects(migrated, setup)).app!;
    for (const [seed, project] of [
      [loaded, viaLoad],
      [migrated, viaRunner],
    ] as const) {
      await seed.storage.ops.updateMany('factory_boards', whereOf(project.scope), {
        created_by: NEW_PROJECT_SEED_ACTOR,
        updated_by: NEW_PROJECT_SEED_ACTOR,
      });
    }
    const before = await stored(migrated.storage, viaRunner.scope);

    // A server's start loads every project before the app can call upsertBoard, so nothing marks the board yet.
    await load(loaded, viaLoad.scope);
    const report = await apply(migrated.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    const expected = await stored(loaded.storage, viaLoad.scope);
    expect(expected.phases).not.toEqual(before.phases);
    expect(await stored(migrated.storage, viaRunner.scope)).toEqual(expected);
  });

  it('imports the markers of a project its load already migrated, rewriting nothing', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('import');
    const { held } = await seedProjects(seed, { held: PRE_MIGRATION.held! });
    await load(seed, held!.scope);
    const before = await stored(seed.storage, held!.scope);
    const version = await seed.storage.ops.findOne(VERSIONS, whereOf(held!.scope));

    const report = await apply(seed.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(await journal(seed.storage, held!.scope)).toEqual(ALL_DONE);
    expect(await stored(seed.storage, held!.scope)).toEqual(before);
    expect(await seed.storage.ops.findOne(VERSIONS, whereOf(held!.scope))).toEqual(version);
  });

  it('records a project with no boards as done without a marker, and its first load still seeds and migrates it', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('empty');
    const { empty } = await seedProjects(seed, { empty: { org: 'org-a' } });

    await apply(seed.storage);

    expect(await journal(seed.storage, empty!.scope)).toEqual(ALL_DONE);
    expect(await stored(seed.storage, empty!.scope)).toMatchObject({ boards: [], applied: null });

    await load(seed, empty!.scope);

    const loaded = await stored(seed.storage, empty!.scope);
    expect(loaded.boards.map(board => board.board_key)).toEqual(['work']);
    expect(loaded.applied).toEqual(KEYS);
  });

  it("blocks the self-review switch on an older cards table that doesn't match its declaration, apart from a pending copy", async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('split-drift');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK], cards: ['intake'] } });
    await demoteCardsToLegacyForTests(seed.storage, project!.cardIds);
    // A column the declaration doesn't know, that no insert would fill: the table can't be registered unchanged.
    await sql(seed.storage, "ALTER TABLE work_items ADD COLUMN surprise TEXT NOT NULL DEFAULT 'x'");

    const report = await apply(seed.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    const row = (await journal(seed.storage, project!.scope))['0002_self_review_switch'];
    expect(row?.status).toBe('blocked');
    expect(row?.error).toMatch(/^Can't tell whether cards from before the work-item split were copied: work_items /);
    expect(await workPhases(seed.storage, project!.scope)).toContain('review');
  });

  it('leaves the self-review switch unapplied while cards from before the work-item split are uncopied, then applies it', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('split');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK], cards: ['intake'] } });
    await demoteCardsToLegacyForTests(seed.storage, project!.cardIds);

    const waiting = await apply(seed.storage);

    expect(waiting).toMatchObject({ outcome: 'finished', complete: false });
    const rows = await journal(seed.storage, project!.scope);
    expect(rows['0001_work_phase_runners']).toEqual({ status: 'done', error: null });
    expect(rows['0002_self_review_switch']).toEqual({
      status: 'blocked',
      error: "Waiting for the work-item split to copy cards from before it: the project's cards can't be read yet.",
    });
    expect(rows['0003_auto_run_switch']?.status).toBe('blocked');
    expect(await workPhases(seed.storage, project!.scope)).toContain('review');
    expect((await stored(seed.storage, project!.scope)).applied).toEqual(['work-phase-runners-v1']);

    await seed.workItems.backfillLegacyCards();
    const finished = await apply(seed.storage);

    expect(finished).toMatchObject({ outcome: 'finished', complete: true });
    expect(await journal(seed.storage, project!.scope)).toEqual(ALL_DONE);
    expect(await workPhases(seed.storage, project!.scope)).not.toContain('review');
    expect((await stored(seed.storage, project!.scope)).applied).toEqual(KEYS);
  });

  it("migrates a database from before the work-item split as far as it can, and leaves the card copy to the server's start", async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const seed = await database.connect('pre-split');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK], cards: ['intake'] } });
    await demoteCardsToLegacyForTests(seed.storage, project!.cardIds);
    // As a release before the split left it: its cards in `work_items`, and none of the split's tables.
    for (const table of [
      'factory_board_items',
      'factory_work_item_sources',
      'factory_work_items',
      'factory_work_item_split_state',
    ]) {
      await sql(seed.storage, `DROP TABLE ${table}`);
    }
    const script = database.open('migrate-script');

    const before = await apply(script);

    expect(before).toMatchObject({ outcome: 'finished', complete: false });
    const rows = await journal(script, project!.scope);
    expect(rows['0001_work_phase_runners']).toEqual({ status: 'done', error: null });
    expect(rows['0002_self_review_switch']).toEqual({
      status: 'blocked',
      error: "Waiting for the work-item split to copy cards from before it: the project's cards can't be read yet.",
    });
    expect(await script.collectionExists!('factory_board_items')).toBe(false);
    expect(await workPhases(script, project!.scope)).toContain('review');

    // The deploy goes on: the new release's server creates the split's tables and copies the cards.
    const server = await database.connect('server');
    await server.workItems.backfillLegacyCards();
    const after = await apply(script);

    expect(after).toMatchObject({ outcome: 'finished', complete: true });
    expect(await journal(script, project!.scope)).toEqual(ALL_DONE);
    expect(await workPhases(script, project!.scope)).not.toContain('review');
  });

  it("blocks the self-review switch on a database from before the split whose cards table doesn't match its declaration", async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const seed = await database.connect('pre-split-drift');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK], cards: ['intake'] } });
    await demoteCardsToLegacyForTests(seed.storage, project!.cardIds);
    for (const table of [
      'factory_board_items',
      'factory_work_item_sources',
      'factory_work_items',
      'factory_work_item_split_state',
    ]) {
      await sql(seed.storage, `DROP TABLE ${table}`);
    }
    await sql(seed.storage, "ALTER TABLE work_items ADD COLUMN surprise TEXT NOT NULL DEFAULT 'x'");
    const script = database.open('migrate-script');

    const report = await apply(script);

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    const rows = await journal(script, project!.scope);
    expect(rows['0001_work_phase_runners']).toEqual({ status: 'done', error: null });
    expect(rows['0002_self_review_switch']?.status).toBe('blocked');
    // Not the copy-wait message a deploy may go on past: no server can copy from this table.
    expect(rows['0002_self_review_switch']?.error).toMatch(
      /^Can't tell whether cards from before the work-item split were copied: work_items /,
    );
    expect(await workPhases(script, project!.scope)).toContain('review');
  });

  it('blocks every board migration on a database missing the split tables with no cards from before the split to copy', async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const seed = await database.connect('no-cards-table');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK] } });
    await sql(seed.storage, 'DROP TABLE factory_board_items');

    const script = database.open('migrate-script');
    const report = await apply(script);

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    expect((await journal(script, project!.scope))['0001_work_phase_runners']).toEqual({
      status: 'blocked',
      error: 'Missing collections: factory_board_items.',
    });
    expect((await stored(seed.storage, project!.scope)).applied).toBeNull();
  });

  it('reads whether cards are uncopied in each batch, so one a previous release writes mid-run blocks the switch', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('split-mid-run');
    const { first, second } = await seedProjects(seed, {
      first: { org: 'org-a', boards: [OLD_WORK] },
      second: { org: 'org-b', boards: [OLD_WORK], cards: ['review'] },
    });
    // The store a previous release still writes to: its cards table from before the split, all copied.
    await createLegacyCardTablesForTests(seed.storage);
    let demoted = false;

    const run = await apply(seed.storage, {
      afterBatch: async ({ migrationId, scopeKey }) => {
        if (demoted || migrationId !== '0002_self_review_switch') return;
        if (scopeKey !== projectScopeKey(first!.scope.orgId, first!.scope.factoryProjectId)) return;
        // The card now sits where only a reader of the tables from before the split sees it.
        await demoteCardsToLegacyForTests(seed.storage, second!.cardIds);
        demoted = true;
      },
    });

    expect(demoted).toBe(true);
    expect(run).toMatchObject({ outcome: 'finished', complete: false });
    expect((await journal(seed.storage, first!.scope))['0002_self_review_switch']?.status).toBe('done');
    expect((await journal(seed.storage, second!.scope))['0002_self_review_switch']?.status).toBe('blocked');
    expect(await workPhases(seed.storage, second!.scope)).toContain('review');
  });

  it('rewrites a project once when a load and the runner reach it together', async () => {
    const reference = await (await createSharedFactoryDatabaseForTests()).connect('race-reference');
    const { project: referenceProject } = await seedProjects(reference, {
      project: { org: 'org-a', boards: [OLD_WORK] },
    });
    await load(reference, referenceProject!.scope);
    const expected = await stored(reference.storage, referenceProject!.scope);

    for (let round = 0; round < 3; round++) {
      const database = await createSharedFactoryDatabaseForTests();
      const runner = await database.connect(`race-runner-${round}`);
      const loader = await database.connect(`race-loader-${round}`);
      const { project } = await seedProjects(runner, { project: { org: 'org-a', boards: [OLD_WORK] } });

      const [report] = await Promise.all([apply(runner.storage), load(loader, project!.scope)]);

      expect(report).toMatchObject({ outcome: 'finished', complete: true });
      expect(await stored(runner.storage, project!.scope), `round ${round}`).toEqual(expected);
      expect(await journal(runner.storage, project!.scope)).toEqual(ALL_DONE);
    }
  });

  it('never rewrites a field a person set back to its old value after the migration', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('edited');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK] } });
    await apply(seed.storage);
    const migrated = (await seed.boards.get(project!.scope, 'work'))!;
    const { key: _key, ...edited } = {
      ...OLD_WORK,
      phases: OLD_WORK.phases.filter(phase => migrated.phases.some(kept => kept.key === phase.key)),
    };
    await seed.boards.replace(project!.scope, 'work', edited, {
      expectedRevision: migrated.revision,
      actor: 'user-1',
    });
    const before = await stored(seed.storage, project!.scope);

    await apply(seed.storage);
    // A store whose journal is gone still finds every key on the project.
    await seed.storage.ops.deleteMany(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: { in: FACTORY_MIGRATIONS.map(({ id }) => id) },
    });
    const again = await apply(seed.storage);

    expect(again).toMatchObject({ outcome: 'finished', complete: true });
    expect(await stored(seed.storage, project!.scope)).toEqual(before);
    expect((await seed.boards.get(project!.scope, 'work'))!.revision).toBe(migrated.revision + 1);
  });

  it('keeps neither the board rewrite nor the marker of a batch that fails after writing', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('rollback');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK] } });
    const dying = FACTORY_MIGRATIONS.map(migration =>
      migration.id === '0002_self_review_switch' && migration.kind === 'data'
        ? {
            ...migration,
            async batch(ctx: Parameters<typeof migration.batch>[0]) {
              await migration.batch(ctx);
              throw new Error('Connection reset after the board write.');
            },
          }
        : migration,
    );

    await apply(seed.storage, { migrations: dying });

    const rows = await journal(seed.storage, project!.scope);
    expect(rows['0002_self_review_switch']).toEqual({
      status: 'failed',
      error: 'Connection reset after the board write.',
    });
    expect(await workPhases(seed.storage, project!.scope)).toContain('review');
    expect((await stored(seed.storage, project!.scope)).applied).toEqual(['work-phase-runners-v1']);

    await apply(seed.storage);

    expect(await workPhases(seed.storage, project!.scope)).not.toContain('review');
    expect((await stored(seed.storage, project!.scope)).applied).toEqual(KEYS);
  });

  it("keeps a self-review phase an app's code declares, and blocks a run that can't see the app's code", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('app-code-board');
    const { project } = await seedProjects(seed, {
      project: { org: 'org-a', boards: [OLD_WORK, SHIP], switches: { self_review_enabled: false } },
    });

    // migrateFactoryStorage() has only the store: it can't tell whether the app declares the board.
    const storeOnly = await apply(seed.storage);

    expect(storeOnly).toMatchObject({ outcome: 'finished', complete: false });
    expect((await journal(seed.storage, project!.scope))['0002_self_review_switch']).toEqual({
      status: 'blocked',
      error: expect.stringContaining('Board "ship" may be declared in the app\'s code'),
    });
    expect(await shipPhases(seed.storage, project!.scope)).toContain('check');
    expect((await stored(seed.storage, project!.scope)).applied).toEqual(['work-phase-runners-v1']);

    // factory.migrate() passes its configured boards, as the load path sees them.
    const withCode = await apply(seed.storage, { boards: createBoardRegistry({ boards: [SHIP_IN_CODE] }) });

    expect(withCode).toMatchObject({ outcome: 'finished', complete: true });
    expect((await journal(seed.storage, project!.scope))['0002_self_review_switch']).toEqual({
      status: 'done',
      error: expect.stringContaining('keeps its self-review phase "check": its code declares it'),
    });
    expect(await shipPhases(seed.storage, project!.scope)).toContain('check');
    expect(await workPhases(seed.storage, project!.scope)).not.toContain('review');
  });

  it('fails, not blocks, a batch that breaks for another reason while cards are uncopied', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('split-broken');
    const { project } = await seedProjects(seed, { project: { org: 'org-a', boards: [OLD_WORK], cards: ['intake'] } });
    await demoteCardsToLegacyForTests(seed.storage, project!.cardIds);
    // The transform itself breaks, inside the same batch that would wait on the copy.
    const brokenSwitch = boardMigration(
      '0002_self_review_switch',
      {
        ...SELF_REVIEW_MIGRATION,
        migrate: () => {
          throw new Error('Board row is corrupt.');
        },
      },
      '0001_work_phase_runners',
    );
    const broken = FACTORY_MIGRATIONS.map(migration =>
      migration.id === '0002_self_review_switch' ? brokenSwitch : migration,
    );

    const report = await apply(seed.storage, { migrations: broken });

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    expect((await journal(seed.storage, project!.scope))['0002_self_review_switch']).toEqual({
      status: 'failed',
      error: 'Board row is corrupt.',
    });
  });

  it('gives a project whose boards predate its version row one, and migrates it as its load would', async () => {
    const loaded = await (await createSharedFactoryDatabaseForTests()).connect('no-version-load');
    const migrated = await (await createSharedFactoryDatabaseForTests()).connect('no-version-migrate');
    const setup = { project: { org: 'org-a', boards: [OLD_WORK] } };
    const { project: viaLoad } = await seedProjects(loaded, setup);
    const { project: viaRunner } = await seedProjects(migrated, setup);
    for (const [seed, scope] of [
      [loaded, viaLoad!.scope],
      [migrated, viaRunner!.scope],
    ] as const) {
      await seed.storage.ops.deleteMany(VERSIONS, whereOf(scope));
    }

    await load(loaded, viaLoad!.scope);
    const report = await apply(migrated.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    const expected = await stored(loaded.storage, viaLoad!.scope);
    expect(expected.applied).toEqual(KEYS);
    expect(await stored(migrated.storage, viaRunner!.scope)).toEqual(expected);
  });

  it('lets a person edit a board while the runner gives its project a version row and rewrites it', async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const editor = await database.connect('edit');
    const runner = await database.connect('run');
    const { project } = await seedProjects(editor, { project: { org: 'org-a', boards: [OLD_WORK] } });
    await editor.storage.ops.deleteMany(VERSIONS, whereOf(project!.scope));
    const { key: _key, ...old } = OLD_WORK;
    let edit: Promise<unknown> | undefined;
    // Start the edit as the runner is about to write the board, so each holds a row the other wants next.
    const [first, ...rest] = FACTORY_MIGRATIONS as FactoryDataMigration[];
    const editMidBatch: FactoryDataMigration = {
      ...first!,
      batch: ctx =>
        first!.batch({
          ...ctx,
          ops: new Proxy(ctx.ops, {
            get(target, name, receiver) {
              const value = Reflect.get(target, name, receiver);
              if (typeof value !== 'function') return value;
              if (name !== 'updateMany') return value.bind(target);
              return async (collection: string, ...args: unknown[]) => {
                if (collection === 'factory_boards' && !edit) {
                  edit = editor.boards.replace(
                    project!.scope,
                    'work',
                    { ...old, name: 'Edited' },
                    { expectedRevision: 1, actor: 'user-1' },
                  );
                  edit.catch(() => {});
                  await new Promise(resolve => setTimeout(resolve, 500));
                }
                return value.call(target, collection, ...args);
              };
            },
          }),
        }),
    };

    const report = await apply(runner.storage, { migrations: [editMidBatch, ...rest] });
    expect(edit, 'the edit started while the runner held the board').toBeDefined();
    const [edited] = await Promise.allSettled([edit!]);

    // Whichever wrote first wins; the other loses on the revision or retries, never on a lock cycle.
    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(await stored(runner.storage, project!.scope)).toMatchObject({ applied: KEYS });
    if (edited!.status === 'fulfilled') {
      expect((await editor.boards.get(project!.scope, 'work'))?.name).toBe('Edited');
    } else {
      expect(edited!.reason).toMatchObject({ code: 'revision_mismatch' });
    }
  });

  it('stops a run whose lease was taken over before it writes another board', async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const a = await database.connect('takeover-a');
    const b = await database.connect('takeover-b');
    const projects = await seedProjects(a, {
      first: { org: 'org-a', boards: [OLD_WORK] },
      second: { org: 'org-b', boards: [OLD_WORK] },
    });
    const paused = deferred();
    const resume = deferred();
    let batches = 0;

    const stale = apply(a.storage, {
      owner: 'runner-a',
      leaseTtlMs: 200,
      async afterBatch() {
        batches++;
        if (batches > 1) return;
        paused.resolve();
        await resume.promise;
      },
    });
    let afterTakeover: Record<string, Awaited<ReturnType<typeof stored>>> = {};
    try {
      await paused.promise;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(await apply(b.storage, { owner: 'runner-b' })).toMatchObject({ outcome: 'finished', complete: true });
      for (const [name, project] of Object.entries(projects))
        afterTakeover[name] = await stored(b.storage, project.scope);
    } finally {
      resume.resolve();
      await stale.catch(() => undefined);
    }

    expect(await stale).toMatchObject({ outcome: 'leaseLost' });
    expect(batches).toBe(1);
    for (const [name, project] of Object.entries(projects)) {
      expect(afterTakeover[name]!.applied).toEqual(KEYS);
      expect(await stored(b.storage, project.scope)).toEqual(afterTakeover[name]);
    }
    const control = await b.storage.ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: CONTROL_MIGRATION_ID,
    });
    expect(control?.lease_owner).toBeNull();
  });
});
