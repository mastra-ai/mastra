import { randomUUID } from 'node:crypto';

import { MAX_CONDITIONS_PER_GROUP } from '@internal/factory-contract';
import type { FactoryStorage } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { occupiedPhasesOf, ProjectBoardCache } from '../boards/project-boards.js';
import { createBoardRegistry } from '../boards/registry.js';
import { boardDefinitionOf } from '../boards/stored-board.js';
import { workBoard } from '../boards/work.js';
import {
  DEFAULT_INTAKE_ROUTES,
  ensureIntakeRoutesWith,
  intakeRoutesDue,
  LINKED_PULL_REQUEST_ROUTE,
  MAX_INTAKE_ROUTES_PER_BOARD,
  PULL_REQUEST_INTAKE_ROUTE,
} from '../storage/domains/boards/base.js';
import type { StoredBoardScope } from '../storage/domains/boards/base.js';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { bootstrapJournal, claimLease, FACTORY_MIGRATIONS_SCHEMA, projectScopeKey } from './journal.js';
import type { MigrationScopeRow } from './journal.js';
import { FACTORY_MIGRATIONS } from './registry.js';
import { runMigrations } from './runner.js';
import type { RunMigrationsOptions } from './runner.js';

const ROUTES = 'factory_intake_routes';
const LOCKS = 'factory_intake_route_locks';
const DECISIONS = 'factory_intake_decisions';
const ROUTE_KEYS = ['pull-request-trust-conditions', 'pull-request-close-working', 'retire-join-routes'];
const ALL_DEFAULTS = DEFAULT_INTAKE_ROUTES.map(({ key }) => key);
const WITHOUT_LINKED = ALL_DEFAULTS.filter(key => key !== 'linked-pull-request');
const JOIN_ROUTE_NAME = 'Pull requests join their issue in Intake or Planning';
const TOO_DEEP_NAME = 'Pull requests that match every condition';
const PUSH_RULE_NAME = 'Pushes go to review';

/** How the release before left a project's routes. */
type RouteState =
  /** Read since every route migration: nothing to do. */
  | 'current'
  /** Created since projects got their lock row at creation, and never read: no defaults yet. */
  | 'new'
  /** From before lock rows, and never read: no lock row at all. */
  | 'unlocked'
  /** From before rules stated their trust conditions: a hidden gate, and a rule too deep to take them. */
  | 'gated'
  /** From before pull requests linked on their own: an admin-changed join route, on a board at the route limit. */
  | 'joining';

interface ProjectSetup {
  org: string;
  routes: RouteState;
  /** Stores no boards yet: its first load seeds them. */
  boardless?: boolean;
}

function whereOf(scope: StoredBoardScope) {
  return { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
}

function routeRow(scope: StoredBoardScope, name: string, position: number, overrides: Record<string, unknown>) {
  return {
    id: randomUUID(),
    ...whereOf(scope),
    name,
    enabled: true,
    position,
    when_condition: null,
    board_key: 'work',
    phase_key: 'pr-review',
    join_closed_issue: false,
    on_events: ['pull_request.opened'],
    revision: 1,
    created_by: 'factory',
    created_at: new Date(),
    updated_by: 'factory',
    updated_at: new Date(),
    ...overrides,
  };
}

/** Projects whose boards are current and whose routes are as `routes` says. */
async function seedProjects(seed: FactoryStorageTestSeed, setups: Record<string, ProjectSetup>) {
  const projects: Record<string, StoredBoardScope> = {};
  for (const [name, setup] of Object.entries(setups)) {
    const project = await seed.projects.create({ orgId: setup.org, userId: 'user-1', input: { name } });
    const scope = { orgId: setup.org, factoryProjectId: project.id };
    const where = whereOf(scope);
    if (!setup.boardless) await seed.boards.seedBoards(scope, [boardDefinitionOf(workBoard)]);
    projects[name] = scope;
    if (setup.routes === 'new') continue;
    if (setup.routes === 'unlocked') {
      await seed.storage.ops.deleteMany(LOCKS, where);
      continue;
    }
    await seed.boards.listIntakeRoutes(scope);
    if (setup.routes === 'gated') {
      await seed.storage.ops.updateMany(LOCKS, where, { route_migrations: null });
      // Stored before the gate column: NULL reads as gated.
      await seed.storage.ops.updateMany(
        ROUTES,
        { ...where, name: PULL_REQUEST_INTAKE_ROUTE.name },
        { outsider_pull_requests_gated: null },
      );
      // As many conditions as a group may hold: the trust conditions don't fit, so the rule is switched off.
      await seed.storage.ops.insertOne(
        ROUTES,
        routeRow(scope, TOO_DEEP_NAME, 90, {
          outsider_pull_requests_gated: null,
          when_condition: {
            operator: 'AND',
            conditions: Array.from({ length: MAX_CONDITIONS_PER_GROUP }, (_, at) => ({
              field: 'item.title',
              operator: 'not_equals',
              value: `skip ${at}`,
            })),
          },
        }),
      );
      // A rule on pushes: it gains a condition on the board's resting phases.
      await seed.storage.ops.insertOne(
        ROUTES,
        routeRow(scope, PUSH_RULE_NAME, 91, {
          outsider_pull_requests_gated: null,
          on_events: ['pull_request.synchronized'],
        }),
      );
    }
    if (setup.routes === 'joining') {
      await seed.storage.ops.updateMany(LOCKS, where, {
        seeded_defaults: WITHOUT_LINKED,
        route_migrations: ROUTE_KEYS.slice(0, 2),
      });
      await seed.storage.ops.deleteMany(ROUTES, { ...where, name: LINKED_PULL_REQUEST_ROUTE.name });
      // An admin widened the shipped join route and still has it on: its retirement is logged.
      await seed.storage.ops.insertOne(
        ROUTES,
        routeRow(scope, JOIN_ROUTE_NAME, 100, {
          join_closed_issue: true,
          when_condition: {
            operator: 'AND',
            conditions: [
              { field: 'source.kind', operator: 'equals', value: 'pull_request' },
              { field: 'author.trusted', operator: 'equals', value: true },
              { field: 'pullRequest.closesIssue', operator: 'equals', value: true },
              { field: 'closedIssue.phase', operator: 'in', value: ['intake', 'planning'] },
              { field: 'closedIssue.hasPullRequest', operator: 'equals', value: false },
            ],
          },
        }),
      );
      const onWork = (await seed.storage.ops.findMany(ROUTES, { ...where, board_key: 'work' })).length;
      for (let at = onWork; at < MAX_INTAKE_ROUTES_PER_BOARD; at++) {
        await seed.storage.ops.insertOne(
          ROUTES,
          routeRow(scope, `Mine ${at}`, 200 + at, {
            on_events: ['work_item.updated'],
            when_condition: { operator: 'AND', conditions: [{ field: 'item.title', operator: 'equals', value: 'x' }] },
          }),
        );
      }
    }
  }
  return projects;
}

/** What a Factory process does on the project before the runner existed: load its boards, read its routes. */
async function readLikeAProcess(seed: FactoryStorageTestSeed, scope: StoredBoardScope) {
  await new ProjectBoardCache({
    codeRegistry: createBoardRegistry(),
    storage: seed.boards,
    projects: seed.projects,
    occupiedPhases: occupiedPhasesOf(seed.workItems),
    warn: () => {},
  }).load(scope);
  return seed.boards.listIntakeRoutes(scope);
}

function apply(storage: FactoryStorage, options: Partial<RunMigrationsOptions> = {}) {
  return runMigrations({ storage, migrations: FACTORY_MIGRATIONS, mode: 'apply', owner: 'runner-a', ...options });
}

/** Stored rows without ids, timestamps, the project or the route ids decisions name, so two stores compare. */
function strip(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([column]) =>
        !['id', 'org_id', 'factory_project_id', 'route_id', 'idempotency_key'].includes(column) &&
        !column.endsWith('_at'),
    ),
  );
}

function sorted(rows: Record<string, unknown>[]) {
  return rows.map(strip).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** The project's stored routes, route decisions and route lock row. */
async function stored(storage: FactoryStorage, scope: StoredBoardScope) {
  const where = whereOf(scope);
  return {
    routes: sorted(await storage.ops.findMany(ROUTES, where)),
    decisions: sorted(await storage.ops.findMany(DECISIONS, where)),
    lock: sorted(await storage.ops.findMany(LOCKS, where)),
  };
}

async function routeJournal(storage: FactoryStorage, scope: StoredBoardScope) {
  return storage.ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
    migration_id: '0008_intake_routes',
    scope_key: projectScopeKey(scope.orgId, scope.factoryProjectId),
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

const PRE_MIGRATION: Record<string, ProjectSetup> = {
  gated: { org: 'org-a', routes: 'gated' },
  joining: { org: 'org-b', routes: 'joining' },
  current: { org: 'org-b', routes: 'current' },
  new: { org: 'org-a', routes: 'new' },
  unlocked: { org: 'org-b', routes: 'unlocked' },
};

describe('intake route migration on the numbered runner', { timeout: 60_000 }, () => {
  it("brings every project's routes up as its first read would, dormant ones and other orgs included", async () => {
    const twin = await (await createSharedFactoryDatabaseForTests()).connect('twin-lazy');
    const viaRead = await seedProjects(twin, PRE_MIGRATION);
    const expected: Record<string, Awaited<ReturnType<typeof stored>>> = {};
    for (const [name, scope] of Object.entries(viaRead)) {
      await readLikeAProcess(twin, scope);
      expected[name] = await stored(twin.storage, scope);
    }

    const migrated = await (await createSharedFactoryDatabaseForTests()).connect('twin-runner');
    const viaRunner = await seedProjects(migrated, PRE_MIGRATION);
    const before = await stored(migrated.storage, viaRunner.gated!);
    const report = await apply(migrated.storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    for (const [name, scope] of Object.entries(viaRunner)) {
      expect(await stored(migrated.storage, scope), name).toEqual(expected[name]);
      expect(await routeJournal(migrated.storage, scope)).toMatchObject({ status: 'done', error: null });
    }
    // Real rewrites: the gated project's rules changed, and both retirements were logged.
    expect((await stored(migrated.storage, viaRunner.gated!)).routes).not.toEqual(before.routes);
    expect(expected.gated!.decisions).toEqual([
      expect.objectContaining({ outcome: 'rule_retired', title: TOO_DEEP_NAME }),
    ]);
    expect(expected.joining!.decisions).toEqual([
      expect.objectContaining({ outcome: 'rule_retired', title: JOIN_ROUTE_NAME }),
    ]);
    // The linked rule took the join route's slot on the board at the limit.
    expect(expected.joining!.routes).toContainEqual(
      expect.objectContaining({ name: LINKED_PULL_REQUEST_ROUTE.name, enabled: true }),
    );
    for (const scope of Object.values(viaRunner)) {
      expect(await migrated.storage.ops.findOne(LOCKS, whereOf(scope))).toMatchObject({
        route_migrations: ROUTE_KEYS,
        seeded_defaults: expect.arrayContaining(ALL_DEFAULTS),
      });
    }
  });

  it('imports the markers of a project whose routes were read since, changing nothing', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('import');
    const { current } = await seedProjects(seed, { current: { org: 'org-a', routes: 'current' } });
    const raw = async () => ({
      routes: await seed.storage.ops.findMany(ROUTES, whereOf(current!), { orderBy: [['id', 'asc']] }),
      lock: await seed.storage.ops.findMany(LOCKS, whereOf(current!)),
      decisions: await seed.storage.ops.findMany(DECISIONS, whereOf(current!)),
    });
    const before = await raw();

    expect(await apply(seed.storage)).toMatchObject({ outcome: 'finished', complete: true });

    // Not a byte changed: revisions, the lock row's `locked_at`, no decision.
    expect(await raw()).toEqual(before);
    expect(await routeJournal(seed.storage, current!)).toMatchObject({ status: 'done', error: null });
  });

  it('gives a project with no route lock its lock row and current routes, which its first read then leaves alone', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('unlocked');
    const { unread } = await seedProjects(seed, { unread: { org: 'org-a', routes: 'unlocked' } });

    expect(await apply(seed.storage)).toMatchObject({ outcome: 'finished', complete: true });

    expect(await routeJournal(seed.storage, unread!)).toMatchObject({ status: 'done', error: null });
    expect(await seed.storage.ops.findOne(LOCKS, whereOf(unread!))).toMatchObject({
      route_migrations: ROUTE_KEYS,
      seeded_defaults: ALL_DEFAULTS,
    });
    const after = await stored(seed.storage, unread!);
    expect(after.routes.map(route => route.name)).toEqual(
      expect.arrayContaining(DEFAULT_INTAKE_ROUTES.map(d => d.route.name)),
    );
    await seed.boards.listIntakeRoutes(unread!);
    expect(await stored(seed.storage, unread!)).toEqual(after);
  });

  // `unlocked` has both insert the project's first lock row: the loser's transaction aborts and retries.
  // One test per fixture, so each test's stores close before the next opens theirs.
  it.each(['joining', 'unlocked'] as const)(
    "updates a project's routes once when a read and the runner reach it together (%s)",
    async routes => {
      const reference = await (await createSharedFactoryDatabaseForTests()).connect(`race-reference-${routes}`);
      const { project: referenceProject } = await seedProjects(reference, { project: { org: 'org-a', routes } });
      await readLikeAProcess(reference, referenceProject!);
      const expected = await stored(reference.storage, referenceProject!);

      for (let round = 0; round < 3; round++) {
        const database = await createSharedFactoryDatabaseForTests();
        const runner = await database.connect(`race-runner-${routes}-${round}`);
        const reader = await database.connect(`race-reader-${routes}-${round}`);
        const { project } = await seedProjects(runner, { project: { org: 'org-a', routes } });

        const [report] = await Promise.all([apply(runner.storage), reader.boards.listIntakeRoutes(project!)]);

        expect(report).toMatchObject({ outcome: 'finished', complete: true });
        const after = await stored(runner.storage, project!);
        expect(after, `${routes} round ${round}`).toEqual(expected);
        // Each key and default once, the linked rule added once, the retirement logged once.
        expect(after.lock).toHaveLength(1);
        const lock = after.lock[0] as { route_migrations: string[]; seeded_defaults: string[] };
        expect(lock.route_migrations).toEqual(ROUTE_KEYS);
        expect(new Set(lock.seeded_defaults).size).toBe(lock.seeded_defaults.length);
        expect(after.routes.filter(route => route.name === LINKED_PULL_REQUEST_ROUTE.name)).toHaveLength(1);
        expect(after.decisions).toHaveLength(routes === 'joining' ? 1 : 0);
      }
    },
  );

  it('leaves a project that stores no boards yet as its first load would, when the runner reaches it first', async () => {
    for (const routes of ['new', 'unlocked'] as const) {
      const reference = await (await createSharedFactoryDatabaseForTests()).connect(`boardless-reference-${routes}`);
      const { project: referenceProject } = await seedProjects(reference, {
        project: { org: 'org-a', routes, boardless: true },
      });
      await readLikeAProcess(reference, referenceProject!);
      const expected = await stored(reference.storage, referenceProject!);

      const seed = await (await createSharedFactoryDatabaseForTests()).connect(`boardless-${routes}`);
      const { project } = await seedProjects(seed, { project: { org: 'org-a', routes, boardless: true } });
      expect(await apply(seed.storage)).toMatchObject({ outcome: 'finished', complete: true });
      await readLikeAProcess(seed, project!);

      expect(await stored(seed.storage, project!), routes).toEqual(expected);
    }
  });

  it('never brings back a default an admin deleted or rewrites a rule an admin set back after the migration', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('edited');
    const { gated } = await seedProjects(seed, { gated: { org: 'org-a', routes: 'gated' } });
    await apply(seed.storage);
    const routes = await seed.boards.listIntakeRoutes(gated!);
    const linked = routes.find(route => route.name === LINKED_PULL_REQUEST_ROUTE.name)!;
    await seed.boards.deleteIntakeRoute(gated!, linked.id, { expectedRevision: linked.revision });
    // The rule as it was before the trust conditions were written into it.
    const intake = routes.find(route => route.name === PULL_REQUEST_INTAKE_ROUTE.name)!;
    await seed.boards.updateIntakeRoute(
      gated!,
      intake.id,
      { when: PULL_REQUEST_INTAKE_ROUTE.when ?? null },
      { expectedRevision: intake.revision, actor: 'user-1' },
    );
    const before = await stored(seed.storage, gated!);

    await apply(seed.storage);
    // A store whose journal is gone still finds every key and default on the lock row.
    await seed.storage.ops.deleteMany(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: { in: FACTORY_MIGRATIONS.map(({ id }) => id) },
    });
    expect(await apply(seed.storage)).toMatchObject({ outcome: 'finished', complete: true });
    await seed.boards.listIntakeRoutes(gated!);

    expect(await stored(seed.storage, gated!)).toEqual(before);
  });

  it("stops a run whose lease was taken over before it updates another project's routes", async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const a = await database.connect('takeover-a');
    const b = await database.connect('takeover-b');
    const projects = await seedProjects(a, {
      first: { org: 'org-a', routes: 'gated' },
      second: { org: 'org-b', routes: 'gated' },
    });
    const paused = deferred();
    const resume = deferred();
    let routeBatches = 0;
    let taken = false;

    const stale = apply(a.storage, {
      leaseTtlMs: 200,
      async afterBatch({ migrationId }) {
        if (migrationId !== '0008_intake_routes') return;
        routeBatches++;
        if (routeBatches > 1) return;
        paused.resolve();
        await resume.promise;
      },
    });
    let untouched: Awaited<ReturnType<typeof stored>> | undefined;
    let updatedFirst: string | undefined;
    try {
      // A run that ends before its first route batch fails here instead of waiting out the timeout.
      await Promise.race([
        paused.promise,
        stale.then(report => {
          throw new Error(`The run ended before its first route batch: ${JSON.stringify(report)}`);
        }),
      ]);
      await new Promise(resolve => setTimeout(resolve, 300));
      // Another run claims the lease and does nothing yet: whichever project the stale run did not
      // reach keeps its old routes.
      await bootstrapJournal(b.storage);
      await claimLease(b.storage, { owner: 'runner-b', ttlMs: 60_000 });
      taken = true;
      for (const [name, scope] of Object.entries(projects)) {
        // The batch committed; the run records the project done after this hook.
        const lock = await b.storage.ops.findOne<{ route_migrations: string[] | null }>(LOCKS, whereOf(scope));
        if (lock?.route_migrations) updatedFirst = name;
        else untouched = await stored(b.storage, scope);
      }
    } finally {
      resume.resolve();
      await stale.catch(() => undefined);
    }

    expect(taken).toBe(true);
    expect(await stale).toMatchObject({ outcome: 'leaseLost' });
    expect(routeBatches).toBe(1);
    expect(updatedFirst).toBeDefined();
    const other = Object.entries(projects).find(([name]) => name !== updatedFirst)![1];
    expect(await stored(b.storage, other)).toEqual(untouched);
    expect((untouched!.lock[0] as { route_migrations: string[] | null }).route_migrations).toBeNull();
  });

  // LibSQL holds its single writer from the batch's first write, so a read can't commit in between.
  it.skipIf(process.env.FACTORY_TEST_STORAGE_BACKEND !== 'postgres')(
    'leaves routes a read updated after the batch found the project due',
    async () => {
      // A replay would add every default again, or narrow already-narrowed rules a second time.
      for (const routes of ['new', 'gated'] as const) {
        const reference = await (await createSharedFactoryDatabaseForTests()).connect(`interleave-reference-${routes}`);
        const { project: referenceProject } = await seedProjects(reference, { project: { org: 'org-a', routes } });
        await readLikeAProcess(reference, referenceProject!);
        const expected = await stored(reference.storage, referenceProject!);

        const database = await createSharedFactoryDatabaseForTests();
        const runner = await database.connect(`interleave-runner-${routes}`);
        const reader = await database.connect(`interleave-reader-${routes}`);
        const { project } = await seedProjects(runner, { project: { org: 'org-a', routes } });
        const sawDue = deferred();
        const resume = deferred();
        const late = FACTORY_MIGRATIONS.map(migration =>
          migration.id === '0008_intake_routes' && migration.kind === 'data'
            ? {
                ...migration,
                async batch(ctx: Parameters<typeof migration.batch>[0]) {
                  expect(await intakeRoutesDue(ctx.ops, project!)).toBe(true);
                  sawDue.resolve();
                  await resume.promise;
                  // Acts on what the check above saw: the update must find the read's work under the lock.
                  await ensureIntakeRoutesWith(ctx.ops, project!);
                  return null;
                },
              }
            : migration,
        );

        const run = apply(runner.storage, { migrations: late });
        try {
          // A run that ends without reaching the check fails here instead of waiting out the timeout.
          await Promise.race([
            sawDue.promise,
            run.then(report => {
              throw new Error(`The run ended before its batch checked the project: ${JSON.stringify(report)}`);
            }),
          ]);
          await reader.boards.listIntakeRoutes(project!);
        } finally {
          resume.resolve();
        }

        expect(await run).toMatchObject({ outcome: 'finished', complete: true });
        expect(await stored(runner.storage, project!), routes).toEqual(expected);
      }
    },
  );

  // The manifest hash covers only 0006's file; this pins what the shared route update does to the
  // rules an older release stored. If it fails, the update changed: ship that as a new migration.
  it('rewrites older rules as this release shipped', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('pinned');
    const { gated, joining } = await seedProjects(seed, {
      gated: PRE_MIGRATION.gated!,
      joining: PRE_MIGRATION.joining!,
    });
    await apply(seed.storage);
    // The linked rule is a default the migration adds where the join rule is switched off.
    const rewritten = [
      PULL_REQUEST_INTAKE_ROUTE.name,
      TOO_DEEP_NAME,
      PUSH_RULE_NAME,
      JOIN_ROUTE_NAME,
      LINKED_PULL_REQUEST_ROUTE.name,
    ];
    const pinned = async (scope: StoredBoardScope) => {
      const { routes, decisions, lock } = await stored(seed.storage, scope);
      return {
        routes: routes.filter(route => rewritten.includes(route.name as string)),
        decisions,
        routeMigrations: (lock[0] as { route_migrations: unknown }).route_migrations,
        seededDefaults: (lock[0] as { seeded_defaults: unknown }).seeded_defaults,
      };
    };
    expect({ gated: await pinned(gated!), joining: await pinned(joining!) }).toMatchSnapshot();
  });

  it('keeps none of the route changes or markers of a batch that fails after writing', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('rollback');
    const { joining } = await seedProjects(seed, { joining: { org: 'org-a', routes: 'joining' } });
    const before = await stored(seed.storage, joining!);
    const dying = FACTORY_MIGRATIONS.map(migration =>
      migration.id === '0008_intake_routes' && migration.kind === 'data'
        ? {
            ...migration,
            async batch(ctx: Parameters<typeof migration.batch>[0]) {
              await migration.batch(ctx);
              throw new Error('Connection reset after the route write.');
            },
          }
        : migration,
    );

    await apply(seed.storage, { migrations: dying });

    expect(await routeJournal(seed.storage, joining!)).toMatchObject({
      status: 'failed',
      error: 'Connection reset after the route write.',
    });
    // No retired join route, logged decision, linked rule or marker outlived the failed batch.
    expect(await stored(seed.storage, joining!)).toEqual(before);

    await apply(seed.storage);

    expect(await seed.storage.ops.findOne(LOCKS, whereOf(joining!))).toMatchObject({ route_migrations: ROUTE_KEYS });
    expect((await stored(seed.storage, joining!)).decisions).toHaveLength(1);
  });

  it('gives a project deleted after the run listed it no lock row or routes, and records it done', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('deleted');
    const { kept, deleted } = await seedProjects(seed, {
      kept: { org: 'org-a', routes: 'unlocked' },
      deleted: { org: 'org-b', routes: 'unlocked' },
    });
    let gone = false;

    // Deleted while 0006 runs: after the run listed the projects for it, before it reached this one.
    const report = await apply(seed.storage, {
      async afterBatch({ migrationId, scopeKey }) {
        if (gone || migrationId !== '0008_intake_routes') return;
        expect(scopeKey).toBe(projectScopeKey(kept!.orgId, kept!.factoryProjectId));
        gone = true;
        await seed.projects.delete({ orgId: deleted!.orgId, id: deleted!.factoryProjectId });
      },
    });

    expect(gone).toBe(true);
    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(await routeJournal(seed.storage, deleted!)).toMatchObject({ status: 'done' });
    expect(await stored(seed.storage, deleted!)).toEqual({ routes: [], decisions: [], lock: [] });
    expect((await stored(seed.storage, kept!)).lock).toHaveLength(1);
  });

  it('holds a project whose board migrations have not finished', async () => {
    const seed = await (await createSharedFactoryDatabaseForTests()).connect('prerequisite');
    const { gated } = await seedProjects(seed, { gated: { org: 'org-a', routes: 'gated' } });
    const before = await stored(seed.storage, gated!);
    // 0005 fails in this project; 0008 must not run ahead of it.
    const broken = FACTORY_MIGRATIONS.map(migration =>
      migration.id === '0005_review_outcomes' && migration.kind === 'data'
        ? {
            ...migration,
            batch: async () => {
              throw new Error('board rewrite failed');
            },
          }
        : migration,
    );

    const report = await apply(seed.storage, { migrations: broken, maxBatchRetries: 0 });

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    expect(await routeJournal(seed.storage, gated!)).toMatchObject({
      status: 'blocked',
      error: 'Waiting for 0005_review_outcomes to finish in this project.',
    });
    expect(await stored(seed.storage, gated!)).toEqual(before);
  });
});
