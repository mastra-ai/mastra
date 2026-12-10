import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage } from '@mastra/pg';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { placesArrival, resolveIntake } from '../../../boards/intake-routing.js';
import { createTriageWorkRegistry } from '../../../boards/test-utils.js';
import { createIsolatedFactoryPostgresForTests } from '../../test-utils.js';
import {
  CATCH_ALL_INTAKE_ROUTE,
  CLOSED_CANCELED_ROUTE,
  CLOSED_COMPLETED_ROUTE,
  ensureIntakeRoutesWith,
  DEFAULT_INTAKE_ROUTE,
  LINKED_PULL_REQUEST_ROUTE,
  DEFAULT_INTAKE_ROUTES,
  MAX_INTAKE_ROUTES_PER_BOARD,
  OUTSIDE_PULL_REQUEST_INTAKE_ROUTE,
  PULL_REQUEST_CLOSED_ISSUE_ROUTE,
  PULL_REQUEST_CLOSED_ROUTE,
  PULL_REQUEST_INTAKE_ROUTE,
  PULL_REQUEST_MERGED_ROUTE,
  PULL_REQUEST_OPENED_ROUTE,
  PULL_REQUEST_REVIEW_REQUESTED_ROUTE,
  PULL_REQUEST_UPDATED_ROUTE,
  REOPENED_ROUTE,
  StoredBoardsStorage,
} from './base.js';

const DEFAULT_NAMES = DEFAULT_INTAKE_ROUTES.map(({ route }) => route.name);
const PULL_REQUEST_EVENT_ROUTES = [
  PULL_REQUEST_MERGED_ROUTE,
  PULL_REQUEST_CLOSED_ROUTE,
  PULL_REQUEST_CLOSED_ISSUE_ROUTE,
  PULL_REQUEST_UPDATED_ROUTE,
  PULL_REQUEST_REVIEW_REQUESTED_ROUTE,
  PULL_REQUEST_OPENED_ROUTE,
];
/** The defaults added after the placement routes, in order: the event routes, then the catch-all. */
const LATER_ROUTE_NAMES = [
  CLOSED_COMPLETED_ROUTE.name,
  CLOSED_CANCELED_ROUTE.name,
  REOPENED_ROUTE.name,
  ...PULL_REQUEST_EVENT_ROUTES.map(({ name }) => name),
  LINKED_PULL_REQUEST_ROUTE.name,
  CATCH_ALL_INTAKE_ROUTE.name,
];
import type { StoredBoardScope, StoredIntakeRouteInput } from './base.js';

const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;

const TRUSTED = {
  operator: 'AND' as const,
  conditions: [{ field: 'item.trusted', operator: 'equals' as const, value: true }],
};

function route(name: string, overrides: Partial<StoredIntakeRouteInput> = {}): StoredIntakeRouteInput {
  return { name, target: { boardKey: 'work' }, ...overrides };
}

/** A route for items labelled `name`: it places some new cards, so routes added after it still can too. */
function labelled(name: string): StoredIntakeRouteInput {
  return route(name, {
    when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: name }] },
  });
}

describe.each(['libsql', ...(postgresUrl ? ['postgres'] : [])])('intake routes on %s', backend => {
  /** One storage client; on libsql a shared `file:` database lets a second client act as another replica. */
  async function open(url: string) {
    const storage =
      backend === 'postgres'
        ? new PgFactoryStorage({ id: `intake-routes-${randomUUID()}`, connectionString: postgresUrl! })
        : new LibSQLFactoryStorage({ id: `intake-routes-${randomUUID()}`, url });
    const boards = storage.registerDomain(new StoredBoardsStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    return { storage, boards };
  }

  async function client(url: string) {
    return (await open(url)).boards;
  }

  /** A project with no routes: the default routes it starts with, deleted. */
  async function emptyProject(boards: StoredBoardsStorage, scope: StoredBoardScope) {
    for (const seeded of await boards.listIntakeRoutes(scope)) {
      await boards.deleteIntakeRoute(scope, seeded.id, { expectedRevision: seeded.revision });
    }
  }

  async function setup({ seeded = false } = {}) {
    let url = ':memory:';
    if (backend === 'libsql') {
      const dir = mkdtempSync(join(tmpdir(), 'factory-intake-routes-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      url = `file:${join(dir, 'routes.db')}`;
    }
    const { storage, boards } = await open(url);
    // The Postgres database is shared across runs, so every test gets its own org.
    const scope: StoredBoardScope = { orgId: `org-${randomUUID()}`, factoryProjectId: 'project-1' };
    if (!seeded) await emptyProject(boards, scope);
    return { storage, boards, scope, secondClient: () => client(url) };
  }

  async function names(boards: StoredBoardsStorage, scope: StoredBoardScope) {
    const routes = await boards.listIntakeRoutes(scope);
    // Positions stay strictly increasing; a delete may leave a gap, which every reader sorts over.
    expect(routes.map(row => row.position)).toEqual([...routes.map(row => row.position)].sort((a, b) => a - b));
    expect(new Set(routes.map(row => row.position)).size).toBe(routes.length);
    return routes.map(row => row.name);
  }

  it('gives a new project the default routes, once, and never brings one back once deleted', async () => {
    const { boards, scope } = await setup({ seeded: true });

    const [seeded, outsidePullRequests, pullRequests, closedCompleted, closedCanceled, reopened, ...rest] =
      await boards.listIntakeRoutes(scope);
    const pullRequestEvents = rest.slice(0, -2);
    const linkedPullRequests = rest.at(-2);
    const catchAll = rest.at(-1);
    expect(seeded).toMatchObject({
      name: DEFAULT_INTAKE_ROUTE.name,
      enabled: true,
      position: 0,
      when: DEFAULT_INTAKE_ROUTE.when,
      on: ['work_item.opened'],
      target: { boardKey: 'work', phaseKey: 'intake' },
      revision: 1,
      createdBy: 'factory',
    });
    // Issues and pull requests have intake rules of their own: outside authors' pull requests
    // come first, so they still wait in Intake.
    expect(outsidePullRequests).toMatchObject({
      name: OUTSIDE_PULL_REQUEST_INTAKE_ROUTE.name,
      position: 1,
      when: OUTSIDE_PULL_REQUEST_INTAKE_ROUTE.when,
      on: ['pull_request.opened'],
      target: { boardKey: 'work', phaseKey: 'intake' },
      createdBy: 'factory',
    });
    expect(pullRequests).toMatchObject({
      name: PULL_REQUEST_INTAKE_ROUTE.name,
      position: 2,
      when: PULL_REQUEST_INTAKE_ROUTE.when,
      on: ['pull_request.opened'],
      target: { boardKey: 'work', phaseKey: 'pr-review' },
      createdBy: 'factory',
    });
    // Closing and reopening an issue move its Work card through routes the admin can edit.
    expect(closedCompleted).toMatchObject({
      name: CLOSED_COMPLETED_ROUTE.name,
      position: 3,
      on: ['work_item.closed'],
      when: { operator: 'AND', conditions: [{ field: 'event.reason', operator: 'equals', value: 'completed' }] },
      target: { boardKey: 'work', phaseKey: 'done' },
      createdBy: 'factory',
    });
    expect(closedCanceled).toMatchObject({
      name: CLOSED_CANCELED_ROUTE.name,
      position: 4,
      on: ['work_item.closed'],
      when: { operator: 'AND', conditions: [{ field: 'event.reason', operator: 'equals', value: 'canceled' }] },
      target: { boardKey: 'work', phaseKey: 'canceled' },
    });
    expect(reopened).toMatchObject({
      name: REOPENED_ROUTE.name,
      position: 5,
      on: ['work_item.reopened'],
      when: null,
      target: { boardKey: 'work', phaseKey: 'intake' },
    });
    // A pull request's merge, close, push, review request and opening by a card's session move its Work card through routes too.
    expect(pullRequestEvents).toMatchObject([
      { position: 6, on: ['pull_request.merged'], when: null, target: { boardKey: 'work', phaseKey: 'done' } },
      {
        position: 7,
        on: ['pull_request.closed'],
        when: PULL_REQUEST_CLOSED_ROUTE.when,
        target: { boardKey: 'work', phaseKey: 'canceled' },
      },
      {
        position: 8,
        on: ['pull_request.closed'],
        when: PULL_REQUEST_CLOSED_ISSUE_ROUTE.when,
        target: { boardKey: 'work', phaseKey: 'intake' },
      },
      {
        position: 9,
        on: ['pull_request.synchronized'],
        when: PULL_REQUEST_UPDATED_ROUTE.when,
        target: { boardKey: 'work', phaseKey: 'pr-review' },
      },
      {
        position: 10,
        on: ['pull_request.review_requested'],
        when: PULL_REQUEST_REVIEW_REQUESTED_ROUTE.when,
        target: { boardKey: 'work', phaseKey: 'pr-review' },
      },
      {
        position: 11,
        on: ['pull_request.opened'],
        when: PULL_REQUEST_OPENED_ROUTE.when,
        target: { boardKey: 'work', phaseKey: 'pr-review' },
      },
    ]);
    // A pull request linked to the card of the issue it closes takes a waiting card to Review.
    expect(linkedPullRequests).toMatchObject({
      name: LINKED_PULL_REQUEST_ROUTE.name,
      position: 12,
      on: ['pull_request.opened'],
      when: LINKED_PULL_REQUEST_ROUTE.when,
      target: { boardKey: 'work', phaseKey: 'pr-review' },
      createdBy: 'factory',
    });
    // Every new issue no route above placed lands in Work › Intake, through a route the admin can re-point.
    expect(catchAll).toMatchObject({
      name: CATCH_ALL_INTAKE_ROUTE.name,
      position: 13,
      on: ['work_item.opened'],
      when: null,
      target: { boardKey: 'work', phaseKey: 'intake' },
      createdBy: 'factory',
    });
    const all = [
      seeded,
      outsidePullRequests,
      pullRequests,
      closedCompleted,
      closedCanceled,
      reopened,
      ...pullRequestEvents,
      linkedPullRequests,
      catchAll,
    ];
    expect(await boards.listIntakeRoutes(scope)).toEqual(all);

    // Each delete re-places the rest, bumping the revision of every route after it.
    for (const doomed of all) {
      const current = (await boards.listIntakeRoutes(scope)).find(row => row.id === doomed!.id)!;
      await boards.deleteIntakeRoute(scope, current.id, { expectedRevision: current.revision });
    }
    expect(await boards.listIntakeRoutes(scope)).toEqual([]);
    expect(await boards.listIntakeRoutes(scope)).toEqual([]);
  });

  it("puts a new project's first route after the default routes, ahead of the catch-all so it can match", async () => {
    const { boards, scope } = await setup({ seeded: true });
    await boards.createIntakeRoute(scope, route('Mine'), 'u');
    expect(await names(boards, scope)).toEqual([...DEFAULT_NAMES.slice(0, -1), 'Mine', CATCH_ALL_INTAKE_ROUTE.name]);
  });

  it('puts a new route ahead of the first route that takes every new card, whoever added it', async () => {
    const { boards, scope } = await setup({ seeded: true });
    const catchAll = (await boards.listIntakeRoutes(scope)).at(-1)!;
    await boards.updateIntakeRoute(
      scope,
      catchAll.id,
      { enabled: false },
      { expectedRevision: catchAll.revision, actor: 'u' },
    );
    // With the seeded catch-all off, nothing takes every new card, so this one goes at the end.
    const mine = await boards.createIntakeRoute(scope, route('Everything else, mine'), 'u');
    const docs = await boards.createIntakeRoute(
      scope,
      route('Docs', {
        when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: 'docs' }] },
      }),
      'u',
    );

    expect((await names(boards, scope)).slice(-3)).toEqual([
      CATCH_ALL_INTAKE_ROUTE.name,
      'Docs',
      'Everything else, mine',
    ]);
    const moved = (await boards.listIntakeRoutes(scope)).find(row => row.id === mine.id)!;
    expect(moved.revision).toBe(mine.revision + 1);
    expect(docs.position).toBe(moved.position - 1);
  });

  it('adds a route that only moves existing cards at the end, since the catch-all never takes a status event', async () => {
    const { boards, scope } = await setup({ seeded: true });
    await boards.createIntakeRoute(scope, route('Merged docs', { on: ['pull_request.merged'] }), 'u');

    expect((await names(boards, scope)).slice(-2)).toEqual([CATCH_ALL_INTAKE_ROUTE.name, 'Merged docs']);
  });

  it('adds a route by name once when two clients ask unless named, and returns the one there', async () => {
    const { boards, scope, secondClient } = await setup({ seeded: true });
    const other = await secondClient();

    const [a, b] = await Promise.all([
      boards.createIntakeRouteUnlessNamed(scope, route('Alerts'), 'factory'),
      other.createIntakeRouteUnlessNamed(scope, route('Alerts'), 'factory'),
    ]);

    expect(a.route.id).toBe(b.route.id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect((await names(boards, scope)).filter(name => name === 'Alerts')).toHaveLength(1);
    // Without it, a same-named route is a second route, as before.
    await boards.createIntakeRoute(scope, route('Alerts'), 'u');
    expect((await names(boards, scope)).filter(name => name === 'Alerts')).toHaveLength(2);
  });

  it('seeds the default routes once when two clients read a new project at once', async () => {
    const { boards, scope, secondClient } = await setup({ seeded: true });
    const other = await secondClient();
    const fresh = { ...scope, factoryProjectId: 'project-fresh' };

    await Promise.all([
      boards.listIntakeRoutes(fresh),
      other.listIntakeRoutes(fresh),
      other.createIntakeRoute(fresh, route('Mine'), 'u'),
    ]);

    expect(await names(boards, fresh)).toEqual([...DEFAULT_NAMES.slice(0, -1), 'Mine', CATCH_ALL_INTAKE_ROUTE.name]);
  });

  /**
   * The state a project set up before the pull request route existed is in: the lock row lists no
   * defaults (`seeded_defaults` null) and the project has only the outside-authors route, written
   * before routes could join a card (`join_closed_issue` unset).
   */
  async function projectFromBeforePullRequestRoute(setupResult: Awaited<ReturnType<typeof setup>>) {
    const { storage, boards, scope } = setupResult;
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    await boards.listIntakeRoutes(scope);
    await storage.ops.updateMany('factory_intake_route_locks', where, { seeded_defaults: null });
    for (const name of [OUTSIDE_PULL_REQUEST_INTAKE_ROUTE.name, PULL_REQUEST_INTAKE_ROUTE.name, ...LATER_ROUTE_NAMES]) {
      await storage.ops.deleteMany('factory_intake_routes', { ...where, name });
    }
    // The outside-authors route as it was first stored: before routes named events.
    await storage.ops.updateMany('factory_intake_routes', where, {
      position: 0,
      join_closed_issue: null,
      on_events: null,
    });
  }

  it("switches off a project's join routes and drops their join, once, and logs each one an admin had changed and still had on", async () => {
    const { storage, boards, scope } = await setup({ seeded: true });
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    await boards.listIntakeRoutes(scope);
    // A project from before pull requests linked on their own: no linked rule yet.
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: DEFAULT_INTAKE_ROUTES.map(({ key }) => key).filter(key => key !== 'linked-pull-request'),
      route_migrations: ['pull-request-trust-conditions', 'pull-request-close-working'],
      // An order derived while the join routes still placed cards.
      intake_order: ['work'],
      intake_order_origin: null,
    });
    await storage.ops.deleteMany('factory_intake_routes', { ...where, name: LINKED_PULL_REQUEST_ROUTE.name });
    const shippedWhen = {
      operator: 'AND',
      conditions: [
        { field: 'source.kind', operator: 'equals', value: 'pull_request' },
        { field: 'author.trusted', operator: 'equals', value: true },
        { field: 'pullRequest.closesIssue', operator: 'equals', value: true },
        { field: 'closedIssue.phase', operator: 'in', value: ['intake'] },
        { field: 'closedIssue.hasPullRequest', operator: 'equals', value: false },
      ],
    };
    const joinRoute = (name: string, when: unknown) => ({
      id: randomUUID(),
      ...where,
      name,
      enabled: true,
      position: 100,
      when_condition: when,
      board_key: 'work',
      phase_key: 'pr-review',
      join_closed_issue: true,
      on_events: ['pull_request.opened'],
      revision: 1,
      created_by: 'factory',
      created_at: new Date(),
      updated_by: 'factory',
      updated_at: new Date(),
    });
    const shipped = joinRoute('Pull requests that close a waiting issue join its card', shippedWhen);
    const widened = joinRoute('Pull requests join their issue in Intake or Planning', {
      ...shippedWhen,
      conditions: shippedWhen.conditions.map(condition =>
        condition.field === 'closedIssue.phase' ? { ...condition, value: ['intake', 'planning'] } : condition,
      ),
    });
    // One an older release already switched off: it loses the join too, and isn't logged again.
    const switchedOff = {
      ...joinRoute('Pull requests join their issue anywhere', null),
      enabled: false,
      position: 102,
    };
    await storage.ops.insertOne('factory_intake_routes', shipped);
    await storage.ops.insertOne('factory_intake_routes', { ...widened, position: 101 });
    await storage.ops.insertOne('factory_intake_routes', switchedOff);

    const routes = await boards.listIntakeRoutes(scope);
    const byName = new Map(routes.map(route => [route.name, route]));
    for (const name of [shipped.name, widened.name, switchedOff.name]) {
      expect(byName.get(name)).toMatchObject({ enabled: false, target: { boardKey: 'work', phaseKey: 'pr-review' } });
    }
    const stored = await storage.ops.findMany<{ join_closed_issue: boolean | null }>('factory_intake_routes', {
      ...where,
      board_key: 'work',
      phase_key: 'pr-review',
    });
    expect(stored.filter(row => row.join_closed_issue)).toEqual([]);
    // Switching rules off forgets the derived order, so it is worked out again from the rules left on.
    expect(await storage.ops.findOne('factory_intake_route_locks', where)).toMatchObject({ intake_order: null });
    // Only the route an admin had changed is named in the decision log: the linked rule doesn't do what it did.
    const logged = await storage.ops.findMany<{ outcome: string; route_id: string; reason: string }>(
      'factory_intake_decisions',
      { ...where, outcome: 'rule_retired' },
    );
    expect(logged).toEqual([
      expect.objectContaining({ route_id: widened.id, reason: expect.stringContaining('card-move rule') }),
    ]);
    await boards.listIntakeRoutes(scope);
    expect(await storage.ops.findMany('factory_intake_decisions', { ...where, outcome: 'rule_retired' })).toHaveLength(
      1,
    );
  });

  it("keeps none of a route update made on a caller's transaction that then fails", async () => {
    const { storage, boards, scope } = await setup({ seeded: true });
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    await boards.listIntakeRoutes(scope);
    // Due a join-route retirement, which logs the changed route, and the linked rule it makes room for.
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: DEFAULT_INTAKE_ROUTES.map(({ key }) => key).filter(key => key !== 'linked-pull-request'),
      route_migrations: ['pull-request-trust-conditions', 'pull-request-close-working'],
    });
    await storage.ops.deleteMany('factory_intake_routes', { ...where, name: LINKED_PULL_REQUEST_ROUTE.name });
    await storage.ops.insertOne('factory_intake_routes', {
      id: randomUUID(),
      ...where,
      name: 'Pull requests join their issue anywhere',
      enabled: true,
      position: 100,
      when_condition: null,
      board_key: 'work',
      phase_key: 'pr-review',
      join_closed_issue: true,
      on_events: ['pull_request.opened'],
      revision: 1,
      created_by: 'factory',
      created_at: new Date(),
      updated_by: 'factory',
      updated_at: new Date(),
    });
    const snapshot = async () => ({
      routes: await storage.ops.findMany('factory_intake_routes', where, { orderBy: [['id', 'asc']] }),
      locks: await storage.ops.findMany('factory_intake_route_locks', where),
      decisions: await storage.ops.findMany('factory_intake_decisions', where),
    });
    const before = await snapshot();

    let updated = false;
    await expect(
      storage.withTransaction(async ops => {
        await ensureIntakeRoutesWith(ops, scope);
        updated = (await ops.findMany('factory_intake_decisions', { ...where, outcome: 'rule_retired' })).length === 1;
        throw new Error('caller gave up');
      }),
    ).rejects.toThrow('caller gave up');

    // The update ran in full inside the transaction, and none of it outlived the rollback.
    expect(updated).toBe(true);
    expect(await snapshot()).toEqual(before);
    // The project's next read still brings it up to date.
    expect(await names(boards, scope)).toContain(LINKED_PULL_REQUEST_ROUTE.name);
    expect(await storage.ops.findOne('factory_intake_route_locks', where)).toMatchObject({
      route_migrations: ['pull-request-trust-conditions', 'pull-request-close-working', 'retire-join-routes'],
    });
  });

  it("gives the linked pull request rule the join route's slot on a board at the route limit", async () => {
    const { storage, boards, scope } = await setup({ seeded: true });
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    const onWork = (await boards.listIntakeRoutes(scope)).filter(route => route.target.boardKey === 'work').length;
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: DEFAULT_INTAKE_ROUTES.map(({ key }) => key).filter(key => key !== 'linked-pull-request'),
      route_migrations: ['pull-request-trust-conditions', 'pull-request-close-working'],
    });
    await storage.ops.deleteMany('factory_intake_routes', { ...where, name: LINKED_PULL_REQUEST_ROUTE.name });
    const row = (name: string, position: number, join: boolean) => ({
      id: randomUUID(),
      ...where,
      name,
      enabled: true,
      position,
      when_condition: join
        ? {
            operator: 'AND',
            conditions: [
              { field: 'source.kind', operator: 'equals', value: 'pull_request' },
              { field: 'author.trusted', operator: 'equals', value: true },
              { field: 'pullRequest.closesIssue', operator: 'equals', value: true },
              { field: 'closedIssue.phase', operator: 'in', value: ['intake'] },
              { field: 'closedIssue.hasPullRequest', operator: 'equals', value: false },
            ],
          }
        : { operator: 'AND', conditions: [{ field: 'item.title', operator: 'equals', value: name }] },
      board_key: 'work',
      phase_key: 'pr-review',
      join_closed_issue: join,
      on_events: [join ? 'pull_request.opened' : 'work_item.updated'],
      revision: 1,
      created_by: 'factory',
      created_at: new Date(),
      updated_by: 'factory',
      updated_at: new Date(),
    });
    // Work at the limit: its routes without the linked rule, the join route, and the admin's own.
    await storage.ops.insertOne(
      'factory_intake_routes',
      row('Pull requests that close a waiting issue join its card', 100, true),
    );
    for (let at = onWork; at < MAX_INTAKE_ROUTES_PER_BOARD; at++) {
      await storage.ops.insertOne('factory_intake_routes', row(`Mine ${at}`, 200 + at, false));
    }

    const routes = await boards.listIntakeRoutes(scope);
    expect(routes.filter(route => route.target.boardKey === 'work')).toHaveLength(MAX_INTAKE_ROUTES_PER_BOARD + 1);
    expect(routes.find(route => route.name === LINKED_PULL_REQUEST_ROUTE.name)).toMatchObject({ enabled: true });
    expect(routes.find(route => route.name === 'Pull requests that close a waiting issue join its card')).toMatchObject(
      {
        enabled: false,
      },
    );
  });

  it('adds each route added since once: the pull request route at the end, the closing-issue route first', async () => {
    const project = await setup({ seeded: true });
    const { boards, scope } = project;
    await projectFromBeforePullRequestRoute(project);
    // Routes the admin added since keep their place ahead of it.
    await project.storage.ops.insertOne('factory_intake_routes', {
      id: randomUUID(),
      org_id: scope.orgId,
      factory_project_id: scope.factoryProjectId,
      name: 'Mine',
      enabled: true,
      position: 1,
      when_condition: null,
      board_key: 'work',
      phase_key: null,
      revision: 1,
      created_by: 'u',
      created_at: new Date(),
      updated_by: 'u',
      updated_at: new Date(),
    });

    const later = [PULL_REQUEST_INTAKE_ROUTE.name, ...LATER_ROUTE_NAMES];
    const order = [DEFAULT_INTAKE_ROUTE.name, 'Mine', ...later];
    // The outside authors' pull request route is a new project's only: the old route already files them.
    expect(await names(boards, scope)).toEqual(order);
    expect(await names(boards, scope)).toEqual(order);
    expect((await boards.listIntakeRoutes(scope))[0]!.on).toEqual(['work_item.created']);
    // A route written before the column reads as one that places a card.
    expect((await boards.listIntakeRoutes(scope))[0]!.target).toEqual({
      boardKey: 'work',
      phaseKey: 'intake',
      moveToBoardKey: null,
    });

    const added = (await boards.listIntakeRoutes(scope)).find(row => row.name === PULL_REQUEST_INTAKE_ROUTE.name)!;
    await boards.deleteIntakeRoute(scope, added.id, { expectedRevision: added.revision });
    expect(await names(boards, scope)).toEqual([DEFAULT_INTAKE_ROUTE.name, 'Mine', ...LATER_ROUTE_NAMES]);
  });

  it('adds the pull request route once when two clients read an older project at once', async () => {
    const project = await setup({ seeded: true });
    await projectFromBeforePullRequestRoute(project);
    const other = await project.secondClient();

    await Promise.all([
      project.boards.listIntakeRoutes(project.scope),
      other.listIntakeRoutes(project.scope),
      other.createIntakeRoute(project.scope, route('Mine'), 'u'),
    ]);

    const listed = await names(project.boards, project.scope);
    expect(listed.filter(name => name === PULL_REQUEST_INTAKE_ROUTE.name)).toHaveLength(1);
    expect(listed[0]).toBe(DEFAULT_INTAKE_ROUTE.name);
    expect(listed.toSorted()).toEqual(
      [...DEFAULT_NAMES.filter(name => name !== OUTSIDE_PULL_REQUEST_INTAKE_ROUTE.name), 'Mine'].toSorted(),
    );
  });

  it('adds the pull request event routes once, at the end, to a project that already had the close and reopen routes', async () => {
    const { storage, boards, scope } = await setup({ seeded: true });
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    // The state a project set up before pull request events were routable is in, with one of
    // its close routes deleted by an admin: that one stays deleted.
    await boards.listIntakeRoutes(scope);
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: [
        'closes-issue',
        'outside-authors',
        'pull-requests',
        'closed-completed',
        'closed-canceled',
        'reopened',
      ],
    });
    for (const { name } of [
      ...PULL_REQUEST_EVENT_ROUTES,
      CLOSED_CANCELED_ROUTE,
      LINKED_PULL_REQUEST_ROUTE,
      CATCH_ALL_INTAKE_ROUTE,
      OUTSIDE_PULL_REQUEST_INTAKE_ROUTE,
    ]) {
      await storage.ops.deleteMany('factory_intake_routes', { ...where, name });
    }
    const placeAt = async (name: string, position: number) =>
      storage.ops.updateMany('factory_intake_routes', { ...where, name }, { position });
    await placeAt(PULL_REQUEST_INTAKE_ROUTE.name, 1);
    await placeAt(CLOSED_COMPLETED_ROUTE.name, 2);
    await placeAt(REOPENED_ROUTE.name, 3);

    const expected = [
      DEFAULT_INTAKE_ROUTE.name,
      PULL_REQUEST_INTAKE_ROUTE.name,
      CLOSED_COMPLETED_ROUTE.name,
      REOPENED_ROUTE.name,
      ...PULL_REQUEST_EVENT_ROUTES.map(({ name }) => name),
      LINKED_PULL_REQUEST_ROUTE.name,
      CATCH_ALL_INTAKE_ROUTE.name,
    ];
    expect(await names(boards, scope)).toEqual(expected);
    expect(await names(boards, scope)).toEqual(expected);
  });

  it('adds the close and reopen routes once, at the end, to a project that already had the placement routes', async () => {
    const { storage, boards, scope } = await setup({ seeded: true });
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    // The state a project set up before event routes existed is in.
    await boards.listIntakeRoutes(scope);
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: ['closes-issue', 'outside-authors', 'pull-requests'],
    });
    for (const name of [...LATER_ROUTE_NAMES, OUTSIDE_PULL_REQUEST_INTAKE_ROUTE.name]) {
      await storage.ops.deleteMany('factory_intake_routes', { ...where, name });
    }
    await storage.ops.updateMany(
      'factory_intake_routes',
      { ...where, name: PULL_REQUEST_INTAKE_ROUTE.name },
      { position: 1 },
    );
    // A route the admin added since keeps its place ahead of them.
    await storage.ops.insertOne('factory_intake_routes', {
      id: randomUUID(),
      ...where,
      name: 'Mine',
      enabled: true,
      position: 2,
      when_condition: null,
      board_key: 'work',
      phase_key: null,
      revision: 1,
      created_by: 'u',
      created_at: new Date(),
      updated_by: 'u',
      updated_at: new Date(),
    });

    const placement = [DEFAULT_INTAKE_ROUTE.name, PULL_REQUEST_INTAKE_ROUTE.name, 'Mine'];
    expect(await names(boards, scope)).toEqual([...placement, ...LATER_ROUTE_NAMES]);
    expect(await names(boards, scope)).toEqual([...placement, ...LATER_ROUTE_NAMES]);

    // A deleted default stays deleted.
    const reopened = (await boards.listIntakeRoutes(scope)).find(row => row.name === REOPENED_ROUTE.name)!;
    await boards.deleteIntakeRoute(scope, reopened.id, { expectedRevision: reopened.revision });
    const remaining = [...placement, ...LATER_ROUTE_NAMES.filter(name => name !== REOPENED_ROUTE.name)];
    expect(await names(boards, scope)).toEqual(remaining);
    expect(await names(boards, scope)).toEqual(remaining);
  });

  it('adds the catch-all once, after the routes a project already had, and never brings it back once deleted', async () => {
    const project = await setup({ seeded: true });
    const { storage, boards, scope } = project;
    const where = { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
    // The state a project set up before the catch-all existed is in, with a route of its admin's own.
    await boards.listIntakeRoutes(scope);
    await storage.ops.updateMany('factory_intake_route_locks', where, {
      seeded_defaults: DEFAULT_INTAKE_ROUTES.filter(({ key }) => key !== 'everything-else').map(({ key }) => key),
    });
    await storage.ops.deleteMany('factory_intake_routes', { ...where, name: CATCH_ALL_INTAKE_ROUTE.name });
    await storage.ops.insertOne('factory_intake_routes', {
      id: randomUUID(),
      ...where,
      name: 'Mine',
      enabled: true,
      position: DEFAULT_INTAKE_ROUTES.length - 1,
      when_condition: TRUSTED,
      board_key: 'work',
      phase_key: null,
      revision: 1,
      created_by: 'u',
      created_at: new Date(),
      updated_by: 'u',
      updated_at: new Date(),
    });
    const other = await project.secondClient();

    await Promise.all([boards.listIntakeRoutes(scope), other.listIntakeRoutes(scope)]);

    const expected = [
      ...DEFAULT_NAMES.filter(name => name !== CATCH_ALL_INTAKE_ROUTE.name),
      'Mine',
      CATCH_ALL_INTAKE_ROUTE.name,
    ];
    expect(await names(boards, scope)).toEqual(expected);
    expect(await names(other, scope)).toEqual(expected);

    const catchAll = (await boards.listIntakeRoutes(scope)).at(-1)!;
    await boards.deleteIntakeRoute(scope, catchAll.id, { expectedRevision: catchAll.revision });
    expect(await names(boards, scope)).toEqual(expected.slice(0, -1));
    expect(await names(other, scope)).toEqual(expected.slice(0, -1));
  });

  it('reads a route condition saved as author.trusted as item.trusted', async () => {
    const { boards, scope } = await setup();
    const saved = await boards.createIntakeRoute(
      scope,
      {
        name: 'Old trust field',
        when: { operator: 'OR', conditions: [{ field: 'author.trusted', operator: 'equals', value: true }] },
        target: { boardKey: 'work' },
      },
      'admin',
    );
    expect((await boards.getIntakeRoute(scope, saved.id))?.when).toEqual({
      operator: 'OR',
      conditions: [{ field: 'item.trusted', operator: 'equals', value: true }],
    });
  });

  it('reads back every field of a route, and fills the defaults', async () => {
    const { boards, scope } = await setup();

    const full = await boards.createIntakeRoute(
      scope,
      route('Trusted to triage', {
        enabled: false,
        when: TRUSTED,
        target: { boardKey: 'work', phaseKey: 'triage' },
      }),
      'user-1',
    );
    const bare = await boards.createIntakeRoute(scope, route('Everything'), 'user-2');

    expect(full).toMatchObject({
      orgId: scope.orgId,
      factoryProjectId: scope.factoryProjectId,
      name: 'Trusted to triage',
      enabled: false,
      position: 0,
      when: TRUSTED,
      target: { boardKey: 'work', phaseKey: 'triage' },
      revision: 1,
      createdBy: 'user-1',
      updatedBy: 'user-1',
    });
    expect(full.createdAt).toBeInstanceOf(Date);
    expect(bare).toMatchObject({
      enabled: true,
      position: 1,
      when: null,
      target: { boardKey: 'work', phaseKey: null },
    });
    expect(await boards.getIntakeRoute(scope, full.id)).toEqual(full);
    expect(await boards.listIntakeRoutes(scope)).toEqual([full, bare]);
  });

  it('refuses a route past the most a board may have, and counts each board on its own', async () => {
    const { boards, scope } = await setup();
    for (let i = 0; i < MAX_INTAKE_ROUTES_PER_BOARD; i += 1) {
      await boards.createIntakeRoute(scope, route(`r${i}`), 'admin');
    }
    await expect(boards.createIntakeRoute(scope, route('one more'), 'admin')).rejects.toMatchObject({
      code: 'intake_route_limit',
    });
    // Another board has a list of its own, so the project holds more than one board's limit.
    await boards.createIntakeRoute(scope, route('ship', { target: { boardKey: 'ship' } }), 'admin');
    expect(await boards.listIntakeRoutes(scope)).toHaveLength(MAX_INTAKE_ROUTES_PER_BOARD + 1);
    expect(await boards.listIntakeRoutes(scope, { boardKey: 'ship' })).toHaveLength(1);

    // Moving a rule onto a full board counts too; a change within the board doesn't.
    const [ship] = await boards.listIntakeRoutes(scope, { boardKey: 'ship' });
    await expect(
      boards.updateIntakeRoute(
        scope,
        ship!.id,
        { target: { boardKey: 'work' } },
        { expectedRevision: ship!.revision, actor: 'admin' },
      ),
    ).rejects.toMatchObject({ code: 'intake_route_limit' });
    expect(await boards.listIntakeRoutes(scope, { boardKey: 'work' })).toHaveLength(MAX_INTAKE_ROUTES_PER_BOARD);
    const [first] = await boards.listIntakeRoutes(scope, { boardKey: 'work' });
    await boards.updateIntakeRoute(
      scope,
      first!.id,
      { target: { boardKey: 'work', phaseKey: 'triage' } },
      { expectedRevision: first!.revision, actor: 'admin' },
    );
  });

  it('keeps a board-only target without a phase', async () => {
    const { boards, scope } = await setup();
    const created = await boards.createIntakeRoute(scope, route('Docs', { target: { boardKey: 'docs' } }), 'u');
    expect(created.target).toEqual({ boardKey: 'docs', phaseKey: null, moveToBoardKey: null });
  });

  it('keeps the board a card-move route sends cards to, apart from the board whose cards it moves', async () => {
    const { boards, scope } = await setup();
    const created = await boards.createIntakeRoute(
      scope,
      route('Ship', {
        on: ['pull_request.opened'],
        target: { boardKey: 'work', moveToBoardKey: 'ship', phaseKey: 'ready' },
      }),
      'u',
    );
    expect(created.target).toEqual({
      boardKey: 'work',
      phaseKey: 'ready',
      moveToBoardKey: 'ship',
    });
    const edited = await boards.updateIntakeRoute(
      scope,
      created.id,
      { target: { boardKey: 'work', phaseKey: 'done' } },
      { expectedRevision: created.revision, actor: 'u' },
    );
    expect(edited.target).toEqual({ boardKey: 'work', phaseKey: 'done', moveToBoardKey: null });
  });

  it('keeps two projects apart', async () => {
    const { boards, scope } = await setup();
    const other = { ...scope, factoryProjectId: 'project-2' };
    await emptyProject(boards, other);
    const mine = await boards.createIntakeRoute(scope, route('Mine'), 'u');
    await boards.createIntakeRoute(other, route('Theirs'), 'u');

    expect(await names(boards, scope)).toEqual(['Mine']);
    expect(await names(boards, other)).toEqual(['Theirs']);
    expect(await boards.getIntakeRoute(other, mine.id)).toBeNull();
    await expect(boards.deleteIntakeRoute(other, mine.id, { expectedRevision: 1 })).rejects.toMatchObject({
      code: 'intake_route_not_found',
    });
  });

  it('changes only the fields a patch names and raises the revision', async () => {
    const { boards, scope } = await setup();
    const created = await boards.createIntakeRoute(
      scope,
      route('Trusted', { when: TRUSTED, target: { boardKey: 'work', phaseKey: 'triage' } }),
      'user-1',
    );

    const renamed = await boards.updateIntakeRoute(
      scope,
      created.id,
      { name: 'Renamed' },
      { expectedRevision: 1, actor: 'user-2' },
    );
    expect(renamed).toMatchObject({
      name: 'Renamed',
      when: TRUSTED,
      target: { boardKey: 'work', phaseKey: 'triage' },
      revision: 2,
      createdBy: 'user-1',
      updatedBy: 'user-2',
    });

    const cleared = await boards.updateIntakeRoute(
      scope,
      created.id,
      { when: null, target: { boardKey: 'docs' }, enabled: false },
      { expectedRevision: 2, actor: 'user-2' },
    );
    expect(cleared).toMatchObject({
      name: 'Renamed',
      when: null,
      target: { boardKey: 'docs', phaseKey: null },
      enabled: false,
      revision: 3,
    });
  });

  describe('the events a route handles', () => {
    const CANCELED = {
      operator: 'AND' as const,
      conditions: [{ field: 'event.reason', operator: 'equals' as const, value: 'canceled' }],
    };

    it('reads back the events it was saved with, and defaults to new issues and pull requests', async () => {
      const { boards, scope } = await setup();
      const closes = await boards.createIntakeRoute(
        scope,
        route('Closed as not planned', {
          on: ['work_item.closed', 'work_item.reopened'],
          when: CANCELED,
          target: { boardKey: 'work', phaseKey: 'canceled' },
        }),
        'u',
      );
      const bare = await boards.createIntakeRoute(scope, route('New cards'), 'u');

      expect(closes).toMatchObject({ on: ['work_item.closed', 'work_item.reopened'] });
      // A route naming no event keeps its old meaning: the legacy event, filing both.
      expect(bare).toMatchObject({ on: ['work_item.created'] });
      expect(await boards.listIntakeRoutes(scope)).toEqual([closes, bare]);
    });

    it('changes the events a route handles as a new revision', async () => {
      const { boards, scope } = await setup();
      const created = await boards.createIntakeRoute(scope, route('Route'), 'u');

      const changed = await boards.updateIntakeRoute(
        scope,
        created.id,
        { on: ['work_item.reopened'] },
        { expectedRevision: 1, actor: 'u2' },
      );
      expect(changed).toMatchObject({ on: ['work_item.reopened'], revision: 2 });
      // A patch that leaves `on` alone keeps it.
      const renamed = await boards.updateIntakeRoute(
        scope,
        created.id,
        { name: 'Renamed' },
        { expectedRevision: 2, actor: 'u2' },
      );
      expect(renamed).toMatchObject({ on: ['work_item.reopened'], revision: 3 });
    });

    it.each([
      ['no event', []],
      ['an unknown event', ['work_item.deleted']],
      ['an event twice', ['work_item.closed', 'work_item.closed']],
      ['activity, which never moves a card', ['work_item.commented']],
    ])('refuses a route that names %s, and stores nothing', async (_, on) => {
      const { boards, scope } = await setup();
      await expect(
        boards.createIntakeRoute(scope, route('Bad', { on: on as StoredIntakeRouteInput['on'] }), 'u'),
      ).rejects.toMatchObject({ code: 'invalid_intake_route' });
      expect(await boards.listIntakeRoutes(scope)).toEqual([]);

      const created = await boards.createIntakeRoute(scope, route('Good'), 'u');
      await expect(
        boards.updateIntakeRoute(
          scope,
          created.id,
          { on: on as StoredIntakeRouteInput['on'] },
          { expectedRevision: 1, actor: 'u' },
        ),
      ).rejects.toMatchObject({ code: 'invalid_intake_route' });
      expect(await boards.getIntakeRoute(scope, created.id)).toEqual(created);
    });

    it('refuses event conditions on a route that only places new cards, including after a patch', async () => {
      const { boards, scope } = await setup();
      await expect(boards.createIntakeRoute(scope, route('New', { when: CANCELED }), 'u')).rejects.toMatchObject({
        code: 'invalid_intake_route',
      });
      const closes = await boards.createIntakeRoute(
        scope,
        route('Closes', { on: ['work_item.closed'], when: CANCELED }),
        'u',
      );
      // Narrowing `on` back to new cards would leave a condition that can never be tested.
      await expect(
        boards.updateIntakeRoute(scope, closes.id, { on: ['work_item.opened'] }, { expectedRevision: 1, actor: 'u' }),
      ).rejects.toMatchObject({ code: 'invalid_intake_route' });
      expect(await boards.getIntakeRoute(scope, closes.id)).toEqual(closes);
    });

    it('refuses a close reason on a route that handles no issue close, including after a patch', async () => {
      const { boards, scope } = await setup();
      // Pull request events carry no reason, so the condition could never match.
      await expect(
        boards.createIntakeRoute(scope, route('Unmerged', { on: ['pull_request.closed'], when: CANCELED }), 'u'),
      ).rejects.toMatchObject({ code: 'invalid_intake_route' });
      const closes = await boards.createIntakeRoute(
        scope,
        route('Closes', { on: ['work_item.closed', 'pull_request.closed'], when: CANCELED }),
        'u',
      );
      await expect(
        boards.updateIntakeRoute(
          scope,
          closes.id,
          { on: ['pull_request.closed'] },
          { expectedRevision: 1, actor: 'u' },
        ),
      ).rejects.toMatchObject({ code: 'invalid_intake_route' });
      expect(await boards.getIntakeRoute(scope, closes.id)).toEqual(closes);
    });

    it('reads a route stored before routes named events as one filing new issues and pull requests', async () => {
      const storage =
        backend === 'postgres'
          ? await createIsolatedFactoryPostgresForTests(postgresUrl!)
          : new LibSQLFactoryStorage({ id: `intake-routes-${randomUUID()}`, url: ':memory:' });
      const boards = storage.registerDomain(new StoredBoardsStorage());
      await storage.init();
      onTestFinished(() => storage.close());
      // The table as it was: without the column this release adds.
      const database = storage.authDatabase!()!;
      const sql = 'ALTER TABLE factory_intake_routes DROP COLUMN on_events';
      if (database.dialect === 'postgres') await database.pool.query(sql);
      else await database.client.execute(sql);
      const scope = { orgId: 'org-1', factoryProjectId: 'project-1' };
      const id = randomUUID();
      await storage.ops.insertOne('factory_intake_routes', {
        id,
        org_id: scope.orgId,
        factory_project_id: scope.factoryProjectId,
        name: 'Old route',
        enabled: true,
        position: 0,
        when_condition: TRUSTED,
        board_key: 'work',
        phase_key: 'triage',
        revision: 1,
        created_by: 'u',
        created_at: new Date(),
        updated_by: 'u',
        updated_at: new Date(),
      });

      // Starting up again adds the columns, empty, to the existing row.
      await boards.init();
      expect(await boards.getIntakeRoute(scope, id)).toMatchObject({
        name: 'Old route',
        when: TRUSTED,
        on: ['work_item.created'],
      });
    });
  });

  it('keeps a route stored on work_item.created filing issues and pull requests, never only issues, with new routes still ahead of it', async () => {
    const storage =
      backend === 'postgres'
        ? await createIsolatedFactoryPostgresForTests(postgresUrl!)
        : new LibSQLFactoryStorage({ id: `intake-routes-${randomUUID()}`, url: ':memory:' });
    const boards = storage.registerDomain(new StoredBoardsStorage());
    await storage.init();
    onTestFinished(() => storage.close());
    const scope = { orgId: 'org-1', factoryProjectId: 'project-1' };
    const id = randomUUID();
    await storage.ops.insertOne('factory_intake_routes', {
      id,
      org_id: scope.orgId,
      factory_project_id: scope.factoryProjectId,
      name: 'Stored before the rename',
      enabled: true,
      position: 0,
      when_condition: null,
      board_key: 'work',
      phase_key: 'triage',
      on_events: ['work_item.created', 'work_item.closed'],
      join_closed_issue: false,
      revision: 1,
      created_by: 'u',
      created_at: new Date(),
      updated_by: 'u',
      updated_at: new Date(),
    });

    const stored = (await boards.getIntakeRoute(scope, id))!;
    // Read as written: `work_item.opened` would narrow it to issues on the next edit.
    expect(stored).toMatchObject({ on: ['work_item.created', 'work_item.closed'] });
    // It keeps filing issues and pull requests with no card.
    expect(placesArrival(stored, { 'source.kind': 'issue' })).toBe(true);
    expect(placesArrival(stored, { 'source.kind': 'pull_request' })).toBe(true);
    expect(
      resolveIntake({
        routes: [stored],
        order: [],
        facts: { 'source.kind': 'issue' },
        registry: createTriageWorkRegistry(),
      }),
    ).toMatchObject({ outcome: 'placed', board: 'work', routeId: id });
    // Still a catch-all for both: a new issue rule and a new pull request rule each go ahead of it.
    for (const on of [['work_item.opened'], ['pull_request.opened']] as const) {
      const placed = await boards.createIntakeRoute(
        scope,
        { name: `New ${on[0]}`, on: [...on], target: { boardKey: 'work', phaseKey: 'intake' } },
        'u',
      );
      const order = (await boards.listIntakeRoutes(scope)).map(route => route.id);
      expect(order.indexOf(placed.id)).toBe(order.indexOf(id) - 1);
    }
  });

  it('refuses a stale update or delete from another client and changes nothing', async () => {
    const { boards, scope, secondClient } = await setup();
    const other = await secondClient();
    const created = await boards.createIntakeRoute(scope, route('Trusted', { when: TRUSTED }), 'user-1');
    const edited = await other.updateIntakeRoute(
      scope,
      created.id,
      { name: 'Edited elsewhere' },
      { expectedRevision: 1, actor: 'user-2' },
    );

    await expect(
      boards.updateIntakeRoute(scope, created.id, { enabled: false }, { expectedRevision: 1, actor: 'user-1' }),
    ).rejects.toMatchObject({ code: 'revision_mismatch' });
    await expect(boards.deleteIntakeRoute(scope, created.id, { expectedRevision: 1 })).rejects.toMatchObject({
      code: 'revision_mismatch',
    });

    expect(await boards.getIntakeRoute(scope, created.id)).toEqual(edited);
    expect(edited.enabled).toBe(true);
  });

  it('refuses to change a route that does not exist', async () => {
    const { boards, scope } = await setup();
    await expect(
      boards.updateIntakeRoute(scope, randomUUID(), { name: 'x' }, { expectedRevision: 1, actor: 'u' }),
    ).rejects.toMatchObject({ code: 'intake_route_not_found' });
    await expect(boards.deleteIntakeRoute(scope, randomUUID(), { expectedRevision: 1 })).rejects.toMatchObject({
      code: 'intake_route_not_found',
    });
  });

  it('deletes a rule near the top without touching the rules after it, so open edits still save', async () => {
    const { storage, boards, scope } = await setup();
    const created = [];
    // Rules spread over two boards, as a project that routes work and docs separately has.
    for (const [index, name] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) {
      created.push(
        await boards.createIntakeRoute(
          scope,
          route(name, {
            when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: name }] },
            target: { boardKey: index % 2 ? 'docs' : 'work' },
          }),
          'u',
        ),
      );
    }
    const before = await boards.listIntakeRoutes(scope);

    // Count route-table writes: on a remote database, rewriting every later rule made the delete
    // take seconds and bumped revisions other open editors held.
    const prototype = Object.getPrototypeOf(storage.ops) as { updateMany: (...args: unknown[]) => Promise<number> };
    const original = prototype.updateMany;
    let routeWrites = 0;
    vi.spyOn(prototype, 'updateMany').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[0] === 'factory_intake_routes') routeWrites += 1;
      return original.apply(this, args as Parameters<typeof original>);
    });
    try {
      await boards.deleteIntakeRoute(scope, created[1]!.id, { expectedRevision: 1 });
    } finally {
      vi.restoreAllMocks();
    }
    expect(routeWrites).toBe(0);

    // The other rules keep their order, revisions and fields exactly.
    expect(await boards.listIntakeRoutes(scope)).toEqual(before.filter(row => row.id !== created[1]!.id));

    // An edit loaded before the delete still saves against the revision it read.
    await boards.updateIntakeRoute(scope, created[4]!.id, { name: 'e2' }, { expectedRevision: 1, actor: 'u' });

    // Later inserts land after the gap, and a reorder still puts the rules where it is told.
    await boards.createIntakeRoute(scope, labelled('g'), 'u');
    expect(await names(boards, scope)).toEqual(['a', 'c', 'd', 'e2', 'f', 'g']);
    const current = await boards.listIntakeRoutes(scope);
    const reordered = await boards.reorderIntakeRoutes(
      scope,
      [current.at(-1)!.id, ...current.slice(0, -1).map(row => row.id)],
      'admin',
    );
    expect(reordered.map(row => row.name)).toEqual(['g', 'a', 'c', 'd', 'e2', 'f']);
    expect(await names(boards, scope)).toEqual(['g', 'a', 'c', 'd', 'e2', 'f']);
  });

  it('reordering one board’s rules over a gap leaves the other board’s rules untouched', async () => {
    const { boards, scope } = await setup();
    const byBoard = (name: string, boardKey: string) =>
      route(name, {
        when: { operator: 'AND', conditions: [{ field: 'item.labels', operator: 'contains', value: name }] },
        target: { boardKey },
      });
    await boards.createIntakeRoute(scope, byBoard('w1', 'work'), 'u');
    const d1 = await boards.createIntakeRoute(scope, byBoard('d1', 'docs'), 'u');
    const w2 = await boards.createIntakeRoute(scope, byBoard('w2', 'work'), 'u');
    const d2 = await boards.createIntakeRoute(scope, byBoard('d2', 'docs'), 'u');
    await boards.createIntakeRoute(scope, byBoard('w3', 'work'), 'u');
    await boards.deleteIntakeRoute(scope, w2.id, { expectedRevision: 1 });

    const reordered = await boards.reorderIntakeRoutes(scope, [d2.id, d1.id], 'admin', { boardKey: 'docs' });

    expect(reordered.map(row => row.name)).toEqual(['d2', 'd1']);
    // The reordered rules trade the board's own position slots; Work's rules keep theirs, so an
    // open Work edit still saves against the revision it read.
    expect((await boards.listIntakeRoutes(scope)).map(row => [row.name, row.position, row.revision])).toEqual([
      ['w1', 0, 1],
      ['d2', 1, 2],
      ['d1', 3, 2],
      ['w3', 4, 1],
    ]);
  });

  it('adds a rule ahead of the catch-all over a gap without touching unrelated rules', async () => {
    const { boards, scope } = await setup();
    await boards.createIntakeRoute(scope, labelled('a'), 'u');
    const b1 = await boards.createIntakeRoute(scope, labelled('b1'), 'u');
    const b2 = await boards.createIntakeRoute(scope, labelled('b2'), 'u');
    await boards.createIntakeRoute(scope, route('everything'), 'u');
    await boards.deleteIntakeRoute(scope, b1.id, { expectedRevision: 1 });
    await boards.deleteIntakeRoute(scope, b2.id, { expectedRevision: 1 });

    // "c" slots into the gap ahead of the catch-all; "a" and the catch-all stay as they were.
    await boards.createIntakeRoute(scope, labelled('c'), 'u');
    expect((await boards.listIntakeRoutes(scope)).map(row => [row.name, row.position, row.revision])).toEqual([
      ['a', 0, 1],
      ['c', 2, 2],
      ['everything', 3, 1],
    ]);
  });

  it('refuses an order that misses, repeats or invents a route, and changes nothing', async () => {
    const { boards, scope } = await setup();
    for (const name of ['a', 'b', 'c']) await boards.createIntakeRoute(scope, labelled(name), 'u');
    const before = await boards.listIntakeRoutes(scope);
    const [a, b, c] = before.map(row => row.id) as [string, string, string];

    for (const ids of [[c, a], [c, a, b, b], [c, a, a], [c, a, randomUUID()], []]) {
      await expect(boards.reorderIntakeRoutes(scope, ids, 'admin')).rejects.toMatchObject({
        code: 'intake_route_set_mismatch',
      });
    }
    expect(await boards.listIntakeRoutes(scope)).toEqual(before);
  });

  it('gives routes created at once by two clients distinct positions', async () => {
    const { boards, scope, secondClient } = await setup();
    const other = await secondClient();

    await Promise.all([
      boards.createIntakeRoute(scope, route('one'), 'user-1'),
      other.createIntakeRoute(scope, route('two'), 'user-2'),
    ]);
    await Promise.all([
      boards.createIntakeRoute(scope, route('three'), 'user-1'),
      other.createIntakeRoute(scope, route('four'), 'user-2'),
    ]);

    expect((await names(boards, scope)).sort()).toEqual(['four', 'one', 'three', 'two']);
  });

  it('ends in one of the two orders when two clients reorder at once', async () => {
    const { boards, scope, secondClient } = await setup();
    const other = await secondClient();
    for (const name of ['a', 'b', 'c', 'd']) await boards.createIntakeRoute(scope, labelled(name), 'u');
    const ids = (await boards.listIntakeRoutes(scope)).map(row => row.id);
    const reversed = [...ids].reverse();
    const rotated = [...ids.slice(1), ids[0]!];

    await Promise.all([
      boards.reorderIntakeRoutes(scope, reversed, 'user-1'),
      other.reorderIntakeRoutes(scope, rotated, 'user-2'),
    ]);

    const final = await names(boards, scope);
    expect([
      ['d', 'c', 'b', 'a'],
      ['b', 'c', 'd', 'a'],
    ]).toContainEqual(final);
  });

  it('keeps positions whole when clients add, delete and edit routes at once', async () => {
    const { boards, scope, secondClient } = await setup();
    const other = await secondClient();
    for (const name of ['a', 'b', 'c']) await boards.createIntakeRoute(scope, labelled(name), 'u');
    const [a, b] = await boards.listIntakeRoutes(scope);

    await Promise.all([
      ...['x', 'y', 'z', 'w'].map((name, index) =>
        (index % 2 ? other : boards).createIntakeRoute(scope, labelled(name), 'u'),
      ),
      other.deleteIntakeRoute(scope, b!.id, { expectedRevision: 1 }),
      boards.updateIntakeRoute(scope, a!.id, { name: 'a2' }, { expectedRevision: 1, actor: 'u' }),
    ]);

    // `names` checks the positions stay distinct and ordered.
    expect((await names(boards, scope)).sort()).toEqual(['a2', 'c', 'w', 'x', 'y', 'z']);
  });

  it('leaves the board definition version alone', async () => {
    const { boards, scope } = await setup();
    const created = await boards.createIntakeRoute(scope, route('a'), 'u');
    await boards.updateIntakeRoute(scope, created.id, { name: 'b' }, { expectedRevision: 1, actor: 'u' });
    await boards.reorderIntakeRoutes(scope, [created.id], 'u');
    await boards.deleteIntakeRoute(scope, created.id, { expectedRevision: 2 });

    expect(await boards.readVersion(scope)).toBeNull();
  });
});
