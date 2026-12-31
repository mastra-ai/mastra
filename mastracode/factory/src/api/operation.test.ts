/**
 * One operation, two transports: the attention receipt served as its API route
 * and offered as an MCP tool answer the same call the same way.
 */

import { randomUUID } from 'node:crypto';

import { LibSQLFactoryStorage } from '@mastra/libsql';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { projectModelPacksOf } from '../boards/board-model-packs.js';
import { createBoardRegistry } from '../boards/index.js';
import { ProjectBoardCache } from '../boards/project-boards.js';
import { attentionOperations } from '../routes/attention.js';
import { BoardRoutes } from '../routes/boards.js';
import { fakeRouteAuth, mountApiRoutes } from '../routes/test-utils.js';
import { WorkItemRoutes } from '../routes/work-items.js';
import type { ParkedRun } from '../session/live-sessions.js';
import { AuditStorage } from '../storage/domains/audit/base.js';
import { AuditDomain } from '../storage/domains/audit/domain.js';
import type { AuditEmitter, EmitAuditInput } from '../storage/domains/audit/domain.js';
import { StoredBoardsStorage } from '../storage/domains/boards/base.js';
import { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { operationOf, operationRoute } from './http.js';
import { createOperationTools, runOperation } from './mcp.js';
import { json } from './operation.js';
import type { FactoryOperation } from './operation.js';
import { requireProject } from './project.js';

const sessionId = '6f1a2b3c-4d5e-4f60-8a71-92b3c4d5e6f7';
const suspendedAt = new Date('2030-01-01T00:00:00.000Z').getTime();
const orgUser = { workosId: 'u1', organizationId: 'org1' };

let seed: FactoryStorageTestSeed;
let projectId = '';
let operations: FactoryOperation[];
const parked = new Map<string, ParkedRun>();

beforeEach(async () => {
  seed = await createFactoryStorageForTests();
  projectId = (await seed.projects.create({ orgId: 'org1', userId: 'u1', input: { name: 'org1 project' } })).id;
  const { item } = await seed.workItems.upsert({
    orgId: 'org1',
    userId: 'u1',
    factoryProjectId: projectId,
    input: {
      title: 'Ship the login fix',
      stages: ['intake'],
      sessions: { work: { sessionId, branch: 'factory/login', threadId: 'thread-1' } },
      metadata: {},
    },
  });
  expect(item.sessions.work?.sessionId).toBe(sessionId);
  parked.clear();
  parked.set(sessionId, { toolName: 'submit_plan', suspendedAt });
  operations = attentionOperations({
    workItems: seed.workItems,
    boards: createBoardRegistry(),
    liveSessions: {
      parked: id => parked.get(id),
      parkedIn: () => [...parked].map(([id, run]) => ({ sessionId: id, run })),
    },
    resolveProject: (input, ctx) => requireProject(seed.projects, input, ctx),
    auth: fakeRouteAuth(),
  });
});

function overHttp(method: string, path: string) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('factoryAuthUser' as never, orgUser as never);
    await next();
  });
  const routes = operations.map(operation => operationRoute(operation, { auth: fakeRouteAuth() }));
  expect(routes.map(route => operationOf(route)?.key)).toEqual(operations.map(operation => operation.key));
  mountApiRoutes(app as never, routes);
  return app.request(path, { method });
}

function toolsFor(access: 'read' | 'write' | 'admin') {
  return createOperationTools({
    operations,
    factoryProjectId: projectId,
    access,
    admin: access === 'admin',
    context: () => ({
      tenant: { orgId: 'org1', userId: 'u1' },
      authEnabled: true,
      surface: 'mcp',
      isAdmin: async () => access === 'admin',
      audit: async () => {},
      origin: () => ({ actorProfile: undefined, context: {} }),
    }),
  });
}

describe('an operation over HTTP and over MCP', () => {
  it('answers a receipt the same way through both adapters', async () => {
    const response = await overHttp(
      'POST',
      `/web/factory/projects/${projectId}/attention/agent-waiting/${sessionId}/${suspendedAt}/read`,
    );
    expect(response.status).toBe(200);
    const overHttpBody = await response.json();
    expect(overHttpBody).toMatchObject({ receipt: { state: 'read' } });

    // Reading again keeps the first read's time, so both calls answer alike.
    const overMcp = await toolsFor('write').factory_attention_read!.execute!(
      { kind: 'agent-waiting', sourceId: sessionId, occurrence: String(suspendedAt) },
      {} as never,
    );
    expect(overMcp).toEqual(overHttpBody);
  });

  it('refuses a stale receipt with the same status and error', async () => {
    parked.delete(sessionId);
    const response = await overHttp(
      'POST',
      `/web/factory/projects/${projectId}/attention/agent-waiting/${sessionId}/${suspendedAt}/archive`,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'attention_item_not_current' });

    await expect(
      toolsFor('write').factory_attention_archive!.execute!(
        { kind: 'agent-waiting', sourceId: sessionId, occurrence: String(suspendedAt) },
        {} as never,
      ),
    ).rejects.toThrow('409: attention_item_not_current');
  });

  it("gives a viewer their inbox's receipt tools, marked as changing something", () => {
    const tools = toolsFor('read');
    for (const name of [
      'factory_attention_read',
      'factory_attention_archive',
      'factory_attention_restore',
      'factory_attention_read_all',
    ]) {
      expect(tools[name]?.mcp?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      // Nothing claims to stay inside the Factory: some operations reach past it.
      expect(tools[name]?.mcp?.annotations).not.toHaveProperty('openWorldHint');
    }
    // Listing the inbox has its own Factory tool.
    expect(tools.factory_attention_list).toBeUndefined();
  });

  it("hands an MCP client the operation's own failure, as the API's error handler does", async () => {
    const read = operations.find(operation => operation.key === 'attentionRead')!;
    const failing: FactoryOperation = {
      ...read,
      handle: async () => {
        throw new Error('Factory source control storage is unavailable');
      },
    };
    const [tool] = Object.values(
      createOperationTools({
        operations: [failing],
        factoryProjectId: projectId,
        access: 'write',
        admin: false,
        context: () => ({
          tenant: { orgId: 'org1', userId: 'u1' },
          authEnabled: true,
          surface: 'mcp',
          isAdmin: async () => false,
          audit: async () => {},
          origin: () => ({ actorProfile: undefined, context: {} }),
        }),
      }),
    );
    await expect(
      tool!.execute!({ kind: 'agent-waiting', sourceId: sessionId, occurrence: String(suspendedAt) }, {} as never),
    ).rejects.toThrow('Factory source control storage is unavailable');
  });

  it('names the fields a validation refusal points at, so the MCP client knows what to fix', async () => {
    const read = operations.find(operation => operation.key === 'attentionRead')!;
    const refusing: FactoryOperation = {
      ...read,
      handle: async () =>
        json(
          {
            error: 'invalid_environment',
            issues: [{ message: 'cron is required', path: ['buildTriggers', 'schedule', 'cron'] }],
          },
          400,
        ),
    };
    const [tool] = Object.values(
      createOperationTools({
        operations: [refusing],
        factoryProjectId: projectId,
        access: 'write',
        admin: false,
        context: () => ({
          tenant: { orgId: 'org1', userId: 'u1' },
          authEnabled: true,
          surface: 'mcp',
          isAdmin: async () => false,
          audit: async () => {},
          origin: () => ({ actorProfile: undefined, context: {} }),
        }),
      }),
    );
    await expect(
      tool!.execute!({ kind: 'agent-waiting', sourceId: sessionId, occurrence: String(suspendedAt) }, {} as never),
    ).rejects.toThrow('400: invalid_environment (buildTriggers.schedule.cron: cron is required)');
  });

  it('gives an MCP client the reason a start was rejected', async () => {
    const read = operations.find(operation => operation.key === 'attentionRead')!;
    const rejecting: FactoryOperation = {
      ...read,
      handle: async () =>
        json({ result: { status: 'rejected', code: 'not_ready', reason: 'Card is not in a startable phase' } }, 422),
    };
    const [tool] = Object.values(
      createOperationTools({
        operations: [rejecting],
        factoryProjectId: projectId,
        access: 'write',
        admin: false,
        context: () => ({
          tenant: { orgId: 'org1', userId: 'u1' },
          authEnabled: true,
          surface: 'mcp',
          isAdmin: async () => false,
          audit: async () => {},
          origin: () => ({ actorProfile: undefined, context: {} }),
        }),
      }),
    );
    await expect(
      tool!.execute!({ kind: 'agent-waiting', sourceId: sessionId, occurrence: String(suspendedAt) }, {} as never),
    ).rejects.toThrow('422: not_ready: Card is not in a startable phase');
  });
});

describe('an admin-only operation over HTTP and over MCP', () => {
  const ADMIN = 'admin-user';
  const MEMBER = 'member-user';

  async function boards() {
    const storage = new LibSQLFactoryStorage({ id: `operation-boards-${randomUUID()}`, url: ':memory:' });
    const projects = storage.registerDomain(new FactoryProjectsStorage());
    const workItems = storage.registerDomain(new WorkItemsStorage());
    const stored = storage.registerDomain(new StoredBoardsStorage());
    const audit = storage.registerDomain(new AuditStorage());
    await storage.init();
    const orgId = 'org1';
    const project = await projects.create({ orgId, userId: ADMIN, input: { name: 'Acme' } });
    const cache = new ProjectBoardCache({
      codeRegistry: createBoardRegistry({ boards: [] }),
      storage: stored,
      projects,
      reviewBoardInUse: scope => workItems.reviewBoardInUse(scope),
      releaseReviewCards: (ops, scope) => workItems.releaseReviewCards(ops, scope, { open: 'move' }),
      projectModelPacks: projectModelPacksOf(projects),
      warn: () => {},
    });
    const auth = fakeRouteAuth({ isOrganizationAdmin: async (_org, userId) => userId === ADMIN });
    const auditDomain = new AuditDomain({ auth, audit, projects });
    const routes = new BoardRoutes({
      auth,
      audit: auditDomain,
      projects,
      workItems,
      storage: stored,
      boards: cache,
    });
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, { workosId: c.req.header('x-user'), organizationId: orgId } as never);
      await next();
    });
    mountApiRoutes(app as never, routes.routes());
    const reset = routes.operations().find(operation => operation.key === 'boardReset')!;
    const base = `/web/factory/projects/${project.id}/boards`;
    async function revision(): Promise<number> {
      const response = await app.request(`${base}/work`, { headers: { 'x-user': ADMIN } });
      return ((await response.json()) as { board: { revision: number } }).board.revision;
    }
    function mcpAs(userId: string, admin: boolean) {
      return {
        factoryProjectId: project.id,
        access: 'write' as const,
        admin,
        context: () => ({
          tenant: { orgId, userId },
          authEnabled: true,
          surface: 'mcp',
          isAdmin: async (org: string) => admin && org === orgId,
          audit: (emitter: AuditEmitter, input: EmitAuditInput) =>
            emitter.emitAs({ tenant: { orgId, userId }, user: { workosId: userId, organizationId: orgId }, input }),
          origin: () => ({ actorProfile: undefined, context: {} }),
        }),
      };
    }
    async function resetsBy(): Promise<string[]> {
      const { events } = await audit.list({ orgId, factoryProjectId: project.id });
      return events.filter(event => event.action.endsWith('.reset')).map(event => event.actorId);
    }
    await cache.describe({ orgId, factoryProjectId: project.id });
    return { app, base, reset, revision, mcpAs, resetsBy };
  }

  it("refuses a member's board reset with the body the API answers, and leaves the board as it was", async () => {
    const { app, base, reset, revision, mcpAs, resetsBy } = await boards();
    const before = await revision();

    const response = await app.request(`${base}/work/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': MEMBER },
      body: JSON.stringify({ expectedRevision: before }),
    });
    expect(response.status).toBe(403);
    const refusal = await response.json();
    expect(refusal).toEqual({
      error: 'organization_admin_required',
      message: 'Organization administrator access is required to change boards.',
    });

    // Called directly, the adapter refuses before the operation runs...
    const args = { boardKey: 'work', body: { expectedRevision: before } };
    await expect(runOperation(reset, args, mcpAs(MEMBER, false))).rejects.toThrow(`403: ${refusal.message}`);
    // ...and the operation refuses on its own when the adapter's view of the caller is wrong.
    await expect(
      runOperation(reset, args, { ...mcpAs(MEMBER, true), context: mcpAs(MEMBER, false).context }),
    ).rejects.toThrow(`403: ${refusal.message}`);
    expect(await revision()).toBe(before);

    expect(await resetsBy()).toEqual([]);

    // An admin's reset goes through the same adapter, audited as them like the API's.
    await expect(runOperation(reset, args, mcpAs(ADMIN, true))).resolves.toMatchObject({
      board: { key: 'work', revision: before + 1 },
    });
    expect(await resetsBy()).toEqual([ADMIN]);
    const overHttp = await app.request(`${base}/work/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': ADMIN },
      body: JSON.stringify({ expectedRevision: before + 1 }),
    });
    expect(overHttp.status).toBe(200);
    expect(await resetsBy()).toEqual([ADMIN, ADMIN]);
  });
});

describe('a revalidated read over HTTP and over MCP', () => {
  it('answers 304 to a matching If-None-Match over HTTP and the body over MCP', async () => {
    const workItemOperations = new WorkItemRoutes({
      auth: fakeRouteAuth(),
      audit: { emit: async () => {}, emitAs: async () => {} } as never,
      projects: seed.projects,
      workItems: seed.workItems,
      queueHealth: seed.queueHealth,
      liveSessions: { parked: () => undefined, parkedIn: () => [], sessionOnThread: () => undefined },
    }).operations();
    const activity = workItemOperations.find(operation => operation.key === 'workItemActivity')!;
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('factoryAuthUser' as never, orgUser as never);
      await next();
    });
    mountApiRoutes(app as never, [operationRoute(activity, { auth: fakeRouteAuth() })]);
    const since = '2000-01-01T00:00:00.000Z';
    const path = `/web/factory/projects/${projectId}/work-items/activity?since=${encodeURIComponent(since)}`;

    const first = await app.request(path);
    expect(first.status).toBe(200);
    const body = await first.json();
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();

    const again = await app.request(path, { headers: { 'if-none-match': etag! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('etag')).toBe(etag);
    expect(await again.text()).toBe('');

    const overMcp = await runOperation(
      activity,
      { query: { since } },
      {
        factoryProjectId: projectId,
        access: 'read',
        admin: false,
        context: () => ({
          tenant: { orgId: 'org1', userId: 'u1' },
          authEnabled: true,
          surface: 'mcp',
          isAdmin: async () => false,
          audit: async () => {},
          origin: () => ({ actorProfile: undefined, context: {} }),
        }),
      },
    );
    expect(overMcp).toEqual(body);
    expect(body).toMatchObject({ total: 1 });
  });
});
