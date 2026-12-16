import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { toBoardSource } from '../boards/project-boards.js';
import { createTriageWorkRegistry } from '../boards/test-utils.js';
import { AuditDomain } from '../storage/domains/audit/domain.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { BoardLiveStateRoutes } from './board-live-state.js';
import { fakeRouteAuth, mountApiRoutes } from './test-utils.js';

const user = { workosId: 'u1', organizationId: 'org1' };

let seed: FactoryStorageTestSeed;
let projectId = '';

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  projectId = (await seed.projects.create({ orgId: 'org1', userId: 'u1', input: { name: 'served' } })).id;
});

function app(emit?: () => Promise<void>) {
  const auth = fakeRouteAuth();
  const audit = new AuditDomain({ auth, audit: seed.audit, projects: seed.projects });
  if (emit) audit.emit = emit;
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  mountApiRoutes(
    hono as never,
    new BoardLiveStateRoutes({
      auth,
      audit,
      projects: seed.projects,
      workItems: seed.workItems,
      boards: toBoardSource(createTriageWorkRegistry()),
    }).routes(),
  );
  return hono;
}

/** A proposed run waiting for a person's approval. */
async function proposal() {
  const { item } = await seed.workItems.upsert({
    orgId: 'org1',
    userId: 'u1',
    factoryProjectId: projectId,
    input: { title: 'A card', stages: ['intake'], sessions: {}, metadata: {}, externalSource: null },
  });
  const now = new Date('2030-01-01T00:00:00.000Z');
  await seed.workItems.commitRuleEvaluation({
    orgId: 'org1',
    factoryProjectId: projectId,
    workItemId: item.id,
    ingress: { identity: 'approve' },
    expectedRevision: item.revision,
    actor: { type: 'system', id: 'rules' },
    outcome: { status: 'accepted' },
    decisions: [{ type: 'invokeSkill', role: 'triage', skillName: 'factory-triage', idempotencyKey: 'approve-triage' }],
    causalChain: [],
    now,
  });
  const [claimed] = await seed.workItems.claimDeferredDecisions({
    ownerId: 'worker-1',
    now,
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    limit: 1,
  });
  if (!claimed) throw new Error('Expected a proposed decision');
  await seed.workItems.proposeDeferredDecision(
    { id: claimed.id, orgId: claimed.orgId, factoryProjectId: claimed.factoryProjectId, ownerId: 'worker-1' },
    now,
  );
  return claimed.id;
}

describe('BoardLiveStateRoutes', () => {
  it('keeps a saved approval successful when the audit emit fails', async () => {
    const id = await proposal();
    const res = await app(async () => {
      throw new Error('audit down');
    }).request(`/web/factory/projects/${projectId}/decisions/${id}/approve`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await seed.workItems.getDeferredDecision('org1', projectId, id))?.approvedBy).toBe('u1');
  });

  // Mastra Platform serves the board without the work-item routes, so a new session page there
  // showed no starters and no activity: both reads answered 404 (FACT-679).
  describe('on a host that serves only the board', () => {
    async function card(title: string, labels: string[]) {
      const { item } = await seed.workItems.upsert({
        orgId: 'org1',
        userId: 'u1',
        factoryProjectId: projectId,
        input: { title, stages: ['intake'], sessions: {}, metadata: { labels }, externalSource: null },
      });
      return item;
    }

    it("counts the cards behind a new session's starters", async () => {
      await card('Login fails', ['bug', 'Auth']);
      await card('Logout is slow', ['Auth']);

      const res = await app().request(`/web/factory/projects/${projectId}/work-items/starters`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ untriaged: 2, unplannedBugs: 1, sweep: { area: 'Auth', count: 2 } });
    });

    it('returns only project run starts in the period and refreshes the band when a run starts', async () => {
      const since = Date.now() - 60_000;
      const item = await card('Login fails', []);
      const run = {
        orgId: 'org1',
        factoryProjectId: projectId,
        occurredAt: new Date(since),
        action: 'factory.run.started',
        actorId: 'worker',
        targets: [],
        metadata: { trace: 'private' },
      };
      await seed.audit.record(run);
      await seed.audit.record({ ...run, orgId: 'other' });
      await seed.audit.record({ ...run, factoryProjectId: 'other' });
      await seed.audit.record({ ...run, action: 'factory.run.ended' });
      await seed.audit.record({ ...run, occurredAt: new Date(since - 1) });
      const server = app();
      const path = `/web/factory/projects/${projectId}/work-items/activity?since=${new Date(since).toISOString()}`;
      const first = await server.request(path);
      expect(await first.json()).toEqual({
        total: 1,
        createdAt: [item.createdAt.toISOString()],
        doneAt: [],
        runStarts: { starts: [since] },
        supportsSessionActivity: false,
      });
      const headers = { 'if-none-match': first.headers.get('etag') ?? '' };
      expect((await server.request(path, { headers })).status).toBe(304);
      await seed.audit.record({ ...run, occurredAt: new Date(since + 1) });
      const next = await server.request(path, { headers });
      expect(await next.json()).toMatchObject({ runStarts: { starts: [since + 1, since] } });
    });
  });
});
