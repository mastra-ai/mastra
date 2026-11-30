import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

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
function app(projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>) {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(
    hono as never,
    new BoardWorkItemRoutes({
      auth: fakeRouteAuth(),
      audit: { emit: async () => undefined },
      projects,
      workItems: seed.workItems,
      boards,
      intakeEvaluator: 'route-list',
      // Places and moves cards; no run driver behind it.
      boardEngine: new DispatcherBoardEngine({
        workItems: seed.workItems,
        boards,
        transitionService: new FactoryTransitionService({ configVersion: 'v1', storage: seed.workItems, boards }),
      }),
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

  it("refuses a card of a project it doesn't serve as missing", async () => {
    const id = await file(other);
    const hono = app(onlyServed());
    expect((await request(hono, 'GET', `/web/factory/projects/${other}/work-items`)).status).toBe(404);
    expect((await request(hono, 'PATCH', `/web/factory/work-items/${id}`, { title: 'Renamed' })).status).toBe(404);
    expect((await request(hono, 'DELETE', `/web/factory/work-items/${id}`)).status).toBe(404);
    expect((await seed.workItems.get({ orgId: 'org1', id }))?.title).toBe('A card');
  });
});
