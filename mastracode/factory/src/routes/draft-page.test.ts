import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { toBoardSource } from '../boards/project-boards.js';
import { createTriageWorkRegistry } from '../boards/test-utils.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { DraftPageRoutes } from './draft-page.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

const user = { workosId: 'u1', organizationId: 'org1' };

let seed: FactoryStorageTestSeed;
let projectId = '';

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  projectId = (await seed.projects.create({ orgId: 'org1', userId: 'u1', input: { name: 'served' } })).id;
});

/** A host that serves the draft page alone, with nothing but auth, projects, work items and boards. */
function app() {
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(
    hono as never,
    new DraftPageRoutes({
      auth: fakeRouteAuth(),
      projects: seed.projects,
      workItems: seed.workItems,
      boards: toBoardSource(createTriageWorkRegistry()),
    }).routes(),
  );
  return hono;
}

async function card(stages: string[]) {
  await seed.workItems.upsert({
    orgId: 'org1',
    userId: 'u1',
    factoryProjectId: projectId,
    input: { title: 'A card', stages, sessions: {}, metadata: {}, externalSource: null },
  });
}

describe('DraftPageRoutes', () => {
  it("serves the starter counts of the project's default board", async () => {
    await card(['intake']);

    const res = await app().request(`/web/factory/projects/${projectId}/work-items/starters`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(FACTORY_ROUTE_CONTRACTS.workItemStarters.responseSchema.parse(body)).toEqual(body);
  });

  it('serves when the project’s cards came in, counting every card', async () => {
    await card(['intake']);
    await card(['intake']);
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const res = await app().request(
      `/web/factory/projects/${projectId}/work-items/activity?since=${encodeURIComponent(since)}`,
    );

    expect(res.status).toBe(200);
    const body = FACTORY_ROUTE_CONTRACTS.workItemActivity.responseSchema.parse(await res.json());
    expect(body.total).toBe(2);
    expect(body.createdAt).toHaveLength(2);
  });

  it('404s for a project outside the caller’s organization', async () => {
    const other = await seed.projects.create({ orgId: 'org2', userId: 'u2', input: { name: 'other' } });

    const res = await app().request(`/web/factory/projects/${other.id}/work-items/starters`);

    expect(res.status).toBe(404);
  });
});
