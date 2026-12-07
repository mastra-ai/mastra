import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import type { FactoryBoardEngine } from '../board-engine/engine.js';
import { DispatcherBoardEngine } from '../board-engine/engine.js';
import { toBoardSource } from '../boards/project-boards.js';
import { createTriageWorkRegistry } from '../boards/test-utils.js';
import { FactoryTransitionService } from '../rules/transition-service.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { BoardWorkItemRoutes } from './board-work-items.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

const user = { workosId: 'u1', organizationId: 'org1' };
const boards = toBoardSource(createTriageWorkRegistry());

let seed: FactoryStorageTestSeed;
let served = '';
let other = '';

/** A host that serves only some of the org's projects. */
function app(
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>,
  {
    engine = true,
    emit = async () => undefined,
    describeRun,
  }: { engine?: boolean; emit?: () => Promise<void>; describeRun?: FactoryBoardEngine['describe'] } = {},
) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(
    hono as never,
    new BoardWorkItemRoutes({
      auth: fakeRouteAuth(),
      audit: { emit },
      projects,
      workItems: seed.workItems,
      boards,
      intakeEvaluator: 'route-list',
      // Places and moves cards; no run driver behind it.
      ...(engine
        ? {
            boardEngine: Object.assign(
              new DispatcherBoardEngine({
                workItems: seed.workItems,
                boards,
                transitionService: new FactoryTransitionService({
                  configVersion: 'v1',
                  storage: seed.workItems,
                  boards,
                }),
              }),
              { describe: describeRun },
            ),
          }
        : {}),
    }).routes(),
  );
  return hono;
}

const onlyServed = (): Pick<FactoryProjectsStorage, 'ensureReady' | 'get'> => ({
  ensureReady: () => seed.projects.ensureReady(),
  get: async ({ orgId, id }) => (id === served ? seed.projects.get({ orgId, id }) : null),
});

function request(hono: Hono, method: string, path: string, body?: unknown) {
  return hono.request(path, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
}

async function file(projectId: string) {
  const res = await request(app(seed.projects), 'POST', `/web/factory/projects/${projectId}/work-items`, {
    title: 'A card',
    stages: ['intake'],
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { workItem: { id: string } }).workItem.id;
}

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  served = (await seed.projects.create({ orgId: 'org1', userId: 'u1', input: { name: 'served' } })).id;
  other = (await seed.projects.create({ orgId: 'org1', userId: 'u1', input: { name: 'other' } })).id;
});

describe('BoardWorkItemRoutes on a host serving some projects', () => {
  it('lists and edits a card of a served project', async () => {
    const id = await file(served);
    const hono = app(onlyServed());
    const list = await request(hono, 'GET', `/web/factory/projects/${served}/work-items`);
    expect(((await list.json()) as { workItems: { id: string }[] }).workItems.map(item => item.id)).toEqual([id]);
    const patched = await request(hono, 'PATCH', `/web/factory/work-items/${id}`, {
      sessions: { execute: { sessionId: 's1', threadId: 't1', branch: 'factory/1' } },
    });
    expect(patched.status).toBe(200);
    expect((await seed.workItems.get({ orgId: 'org1', id }))?.sessions.execute?.threadId).toBe('t1');
  });

  it('exposes run state only for cards in the requested project', async () => {
    const id = await file(served);
    const foreignId = await file(other);
    const runState = {
      state: 'needs_attention',
      phase: 'intake',
      probes: 0,
      attempts: 1,
      failure: 'run_failed',
      reason: 'Interrupted',
    } as const;
    const hono = app(seed.projects, {
      describeRun: async ({ workItemId }) => {
        expect(workItemId).toBe(id);
        return runState;
      },
    });
    const path = `/web/factory/projects/${served}/work-items`;
    const response = await request(hono, 'GET', `${path}/${id}/run-state`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ runState });
    expect((await request(hono, 'GET', `${path}/${foreignId}/run-state`)).status).toBe(404);
  });

  it("refuses a card of a project it doesn't serve as missing", async () => {
    const id = await file(other);
    const hono = app(onlyServed());
    expect((await request(hono, 'GET', `/web/factory/projects/${other}/work-items`)).status).toBe(404);
    expect((await request(hono, 'PATCH', `/web/factory/work-items/${id}`, { title: 'Renamed' })).status).toBe(404);
    expect((await request(hono, 'DELETE', `/web/factory/work-items/${id}`)).status).toBe(404);
    expect((await seed.workItems.get({ orgId: 'org1', id }))?.title).toBe('A card');
  });

  it('answers a wrong stage count on board assignment after the existing checks', async () => {
    const card = (board?: string) =>
      seed.workItems.upsert({
        orgId: 'org1',
        userId: 'u1',
        factoryProjectId: served,
        input: {
          title: 'A card',
          stages: ['intake'],
          sessions: {},
          metadata: {},
          ...(board ? { board } : {}),
          externalSource: null,
        },
      });
    const hono = app(onlyServed());
    const assign = { board: 'work', stages: ['intake', 'triage'] };

    const { item: assigned } = await card('work');
    const conflict = await request(hono, 'PATCH', `/web/factory/work-items/${assigned.id}`, assign);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'board_already_assigned' });

    const { item: loose } = await card();
    const invalid = await request(hono, 'PATCH', `/web/factory/work-items/${loose.id}`, assign);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid_board_migration_phase' });
  });

  it('moves a card through the engine the host supplies', async () => {
    const id = await file(served);
    const card = await seed.workItems.get({ orgId: 'org1', id });
    const res = await request(
      app(onlyServed()),
      'POST',
      `/web/factory/projects/${served}/work-items/${id}/transition`,
      {
        board: card?.board,
        stage: 'triage',
        expectedRevision: card?.revision,
        requestId: '00000000-0000-4000-8000-000000000001',
        cause: 'test',
      },
    );
    expect(res.status).toBe(200);
    expect((await seed.workItems.get({ orgId: 'org1', id }))?.stages).toEqual(['triage']);
  });

  it('refuses filings and moves without an engine, writing nothing', async () => {
    const id = await file(served);
    const hono = app(onlyServed(), { engine: false });
    const filed = await request(hono, 'POST', `/web/factory/projects/${served}/work-items`, {
      title: 'Another',
      stages: ['intake'],
    });
    expect(filed.status).toBe(503);
    const moved = await request(hono, 'POST', `/web/factory/projects/${served}/work-items/${id}/transition`, {
      board: 'work',
      stage: 'triage',
      expectedRevision: 1,
      requestId: '00000000-0000-4000-8000-000000000002',
      cause: 'test',
    });
    expect(moved.status).toBe(503);
    const items = await seed.workItems.listShared({ orgId: 'org1', factoryProjectId: served });
    expect(items.map(item => [item.id, item.stages])).toEqual([[id, ['intake']]]);
  });

  it('keeps a saved edit and deletion successful when the audit emit fails', async () => {
    const id = await file(served);
    const hono = app(onlyServed(), { emit: async () => Promise.reject(new Error('audit down')) });
    expect((await request(hono, 'PATCH', `/web/factory/work-items/${id}`, { title: 'Renamed' })).status).toBe(200);
    expect((await seed.workItems.get({ orgId: 'org1', id }))?.title).toBe('Renamed');
    expect((await request(hono, 'DELETE', `/web/factory/work-items/${id}`)).status).toBe(200);
    expect(await seed.workItems.get({ orgId: 'org1', id })).toBeNull();
  });

  it('keeps a saved filing successful when the audit emit fails', async () => {
    const hono = app(onlyServed(), { emit: async () => Promise.reject(new Error('audit down')) });
    const filed = await request(hono, 'POST', `/web/factory/projects/${served}/work-items`, {
      title: 'Filed',
      stages: ['intake'],
    });
    expect(filed.status).toBe(200);
    const items = await seed.workItems.listShared({ orgId: 'org1', factoryProjectId: served });
    expect(items.map(item => item.title)).toEqual(['Filed']);
  });
});
