/**
 * One operation, two transports: the attention receipt served as its API route
 * and offered as an MCP tool answer the same call the same way.
 */

import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { createBoardRegistry } from '../boards/index.js';
import { attentionOperations } from '../routes/attention.js';
import { fakeRouteAuth, mountApiRoutes } from '../routes/test-utils.js';
import type { ParkedRun } from '../session/live-sessions.js';
import { createFactoryStorageForTests } from '../storage/test-utils.js';
import type { FactoryStorageTestSeed } from '../storage/test-utils.js';
import { operationOf, operationRoute } from './http.js';
import { createOperationTools } from './mcp.js';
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
    context: () => ({ tenant: { orgId: 'org1', userId: 'u1' }, isAdmin: async () => access === 'admin' }),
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
    }
    // Listing the inbox has its own Factory tool.
    expect(tools.factory_attention_list).toBeUndefined();
  });
});
