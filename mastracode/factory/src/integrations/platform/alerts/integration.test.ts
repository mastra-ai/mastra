import { RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IntegrationContext } from '../../base.js';
import { problem, startFakePlatform } from '../foundation/test-utils.js';
import type { FakePlatform, FakeReply } from '../foundation/test-utils.js';
import { createPlatformStorageForTests, mountApiRoutes } from '../test-utils.js';

import { PlatformAlertsIntegration, alertsClientConfigFromEnv } from './integration.js';

describe('alertsClientConfigFromEnv', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('talks to the Platform api Platform injected, not the integrations service', () => {
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', 'tok');
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', 'https://integrations.example');
    vi.stubEnv('MASTRA_SHARED_API_URL', 'https://api.example/v1');
    vi.stubEnv('MASTRA_ALERTS_API_URL', '');
    expect(alertsClientConfigFromEnv()).toEqual({ baseUrl: 'https://api.example' });
  });

  it('prefers MASTRA_ALERTS_API_URL, and falls back to production', () => {
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', 'tok');
    vi.stubEnv('MASTRA_SHARED_API_URL', 'https://api.example/v1');
    vi.stubEnv('MASTRA_ALERTS_API_URL', 'https://alerts.example/');
    expect(alertsClientConfigFromEnv().baseUrl).toBe('https://alerts.example');
    vi.stubEnv('MASTRA_ALERTS_API_URL', '');
    vi.stubEnv('MASTRA_SHARED_API_URL', '');
    expect(alertsClientConfigFromEnv().baseUrl).toBe('https://platform.mastra.ai');
  });
});

// Tool assembly (`extraTools`) calls `agentTools` on every run start and every cold build. The
// connection behind it does not depend on the run, so the Platform is asked at most once a minute.
describe('PlatformAlertsIntegration agent tools', () => {
  const CONNECTION_PATH = '/v1/server/alerts/connection';
  const ALERT_TOOLS = ['alert_list_traces', 'alert_get_trace', 'alert_list_logs', 'alert_metric_aggregate'];

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** A Platform whose alerts connection answers with `reply()`, or holds until `hold` settles. */
  async function setup() {
    const platform: FakePlatform = await startFakePlatform();
    const state: { reply: () => FakeReply; hold?: Promise<void> } = {
      reply: () => connected('org-1'),
    };
    platform.route = (method, path) => {
      if (method === 'PUT' && path === CONNECTION_PATH) {
        state.reply = () => connected('org-1');
        return connected('org-1');
      }
      if (method !== 'GET' || path !== CONNECTION_PATH) return undefined;
      const reply = state.reply();
      return state.hold ? state.hold.then(() => reply) : reply;
    };
    const seed = await createPlatformStorageForTests();
    const own = await seed.projects.create({ orgId: 'org-1', userId: 'user-1', input: { name: 'Own' } });
    const other = await seed.projects.create({ orgId: 'org-2', userId: 'user-2', input: { name: 'Other' } });
    const integration = new PlatformAlertsIntegration({
      connect: { baseUrl: platform.baseUrl, accessToken: 'platform-secret' },
    });
    const auth = {
      enabled: () => true,
      ensureUser: vi.fn(async () => ({})),
      tenant: () => ({ orgId: 'org-1', userId: 'user-1' }),
      isOrganizationAdmin: vi.fn(async () => true),
    };
    // Factory hands the integration its storage through `routes()` (and `workers()`) at boot.
    const app = new Hono();
    mountApiRoutes(
      app,
      integration.routes({ auth, storage: { projects: seed.projects } } as unknown as IntegrationContext),
    );
    const toolsFor = async (projectId: string) =>
      Object.keys(await integration.agentTools({ requestContext: sessionIn(projectId) }));
    const requests = () => platform.count('GET', CONNECTION_PATH);
    return { platform, state, integration, app, own, other, toolsFor, requests };
  }

  function connected(organizationId: string): FakeReply {
    return { status: 200, body: { organizationId, factoryProjectId: 'proj-factory', connectedAt: 'then' } };
  }

  function sessionIn(projectId: string): RequestContext {
    const requestContext = new RequestContext();
    requestContext.set('controller', { getState: () => ({ factoryProjectId: projectId }), sessionId: 'session-1' });
    return requestContext;
  }

  function deferred() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => (release = resolve));
    return { promise, release };
  }

  // Mutation caught: no cache. The next test catches a cache without in-flight sharing.
  it('asks the Platform once for runs that start within a minute', async () => {
    const { own, toolsFor, requests } = await setup();

    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    expect(requests()).toBe(1);
  });

  it('shares one request between run starts that arrive together', async () => {
    const { own, state, toolsFor, requests } = await setup();
    const answer = deferred();
    state.hold = answer.promise;

    const all = Promise.all([toolsFor(own.id), toolsFor(own.id), toolsFor(own.id)]);
    await vi.waitFor(() => expect(requests()).toBe(1));
    // Room for the other two to send their own request if they did not share the first.
    await new Promise(resolve => setTimeout(resolve, 100));
    answer.release();

    expect(await all).toEqual([ALERT_TOOLS, ALERT_TOOLS, ALERT_TOOLS]);
    expect(requests()).toBe(1);
  });

  // Most orgs are not connected, and the Platform says so with a 404. Mutation caught: null read as a miss.
  it('remembers that the org is not connected', async () => {
    const { own, state, toolsFor, requests } = await setup();
    state.reply = () => problem(404, 'not_found');

    expect(await toolsFor(own.id)).toEqual([]);
    expect(await toolsFor(own.id)).toEqual([]);
    expect(requests()).toBe(1);
  });

  // Mutation caught: a rejected read kept in the cache.
  it('fails the first run as before when the Platform errors, and asks again on the next', async () => {
    const { own, state, toolsFor, requests } = await setup();
    state.reply = () => problem(500, 'internal_error');

    await expect(toolsFor(own.id)).rejects.toThrow();
    state.reply = () => connected('org-1');
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    expect(requests()).toBe(2);
  });

  // Mutations caught: a blocking refresh after the minute, or no refresh at all.
  it('keeps offering the last answer while one refresh runs after a minute, then uses the new one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { own, state, toolsFor, requests } = await setup();
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);

    vi.setSystemTime(Date.now() + 61_000);
    const refresh = deferred();
    state.hold = refresh.promise;
    state.reply = () => problem(404, 'not_found');
    expect(await Promise.all([toolsFor(own.id), toolsFor(own.id)])).toEqual([ALERT_TOOLS, ALERT_TOOLS]);
    await vi.waitFor(() => expect(requests()).toBe(2));
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);

    refresh.release();
    state.hold = undefined;
    await vi.waitFor(async () => expect(await toolsFor(own.id)).toEqual([]));
    expect(requests()).toBe(2);
  });

  // Mutation caught: no upper bound on how long a failing Platform leaves the last answer in use.
  it('serves the last answer through Platform errors for at most ten minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { own, state, toolsFor, requests } = await setup();
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);

    state.reply = () => problem(503, 'unavailable');
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    await vi.waitFor(() => expect(requests()).toBe(2));

    vi.setSystemTime(Date.now() + 5 * 60_000);
    await expect(toolsFor(own.id)).rejects.toThrow();
  });

  // Mutation caught: `connect()` leaving the cache.
  it('offers the tools on the next run after an admin connects, without waiting a minute', async () => {
    const { own, state, integration, toolsFor, requests } = await setup();
    state.reply = () => problem(404, 'not_found');
    expect(await toolsFor(own.id)).toEqual([]);

    await integration.connect();

    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    expect(requests()).toBe(2);
  });

  // Mutation caught: a read from before the connect storing the old answer (no generation check).
  it('does not keep a read that was running when the admin connected', async () => {
    const { own, state, integration, toolsFor, requests } = await setup();
    state.reply = () => problem(404, 'not_found');
    const before = deferred();
    state.hold = before.promise;

    const running = toolsFor(own.id);
    await vi.waitFor(() => expect(requests()).toBe(1));
    await integration.connect();
    before.release();
    state.hold = undefined;
    expect(await running).toEqual([]);

    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);
    expect(requests()).toBe(2);
  });

  // The credential reads one org's observability data. Mutation caught: the org check skipped on a cached answer.
  it('gives a project of another org no alert tools, even with the connection cached', async () => {
    const { own, other, toolsFor, requests } = await setup();
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);

    expect(await toolsFor(other.id)).toEqual([]);
    expect(await toolsFor('missing-project')).toEqual([]);
    expect(requests()).toBe(1);
  });

  // Admin pages decide on what the Platform says now. Mutation caught: routes moved onto the cache.
  it('keeps the status page on a fresh read', async () => {
    const { own, app, toolsFor, requests } = await setup();
    expect(await toolsFor(own.id)).toEqual(ALERT_TOOLS);

    await app.request('/web/mastra-alerts/status');
    await app.request('/web/mastra-alerts/status');
    expect(requests()).toBe(3);
  });
});


describe('PlatformAlertsIntegration connect', () => {
  afterEach(() => vi.unstubAllEnvs());

  // Platform takes the Factory's project from a project token, but an org secret key must name it.
  it("names the deployment's project, so an org secret key can connect too", async () => {
    vi.stubEnv('MASTRA_PROJECT_ID', 'proj-factory');
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ organizationId: 'org-1', factoryProjectId: 'proj-factory', connectedAt: 'now' }),
    );
    const integration = new PlatformAlertsIntegration({
      connect: { baseUrl: 'https://api.example', accessToken: 'sk_org', fetch },
    });

    await integration.connect();

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://api.example/v1/server/alerts/connection');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ factoryProjectId: 'proj-factory' });
  });
});

describe('POST /web/mastra-alerts/connect', () => {
  afterEach(() => vi.unstubAllEnvs());

  function setup(options: {
    orgId: string;
    admin: boolean;
    connectedOrgId?: string;
    credentialOrgId?: string;
    deploymentOrgId?: string;
  }) {
    vi.stubEnv('MASTRA_ORGANIZATION_ID', options.deploymentOrgId ?? 'org-1');
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return Response.json({
          organizationId: options.credentialOrgId ?? 'org-1',
          factoryProjectId: 'proj-factory',
          connectedAt: 'now',
        });
      }
      if (!options.connectedOrgId) return Response.json({ error: 'not_found' }, { status: 404 });
      return Response.json({
        organizationId: options.connectedOrgId,
        factoryProjectId: 'proj-factory',
        connectedAt: 'then',
      });
    });
    const integration = new PlatformAlertsIntegration({
      connect: { baseUrl: 'https://api.example', accessToken: 'tok', fetch },
    });
    const auth = {
      enabled: () => true,
      ensureUser: vi.fn(async () => ({})),
      tenant: () => ({ orgId: options.orgId, userId: 'user-1' }),
      isOrganizationAdmin: vi.fn(async () => options.admin),
    };
    const ctx = { auth, storage: { projects: {} } } as unknown as IntegrationContext;
    const app = new Hono();
    mountApiRoutes(app, integration.routes(ctx));
    const puts = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').length;
    const connect = () => app.request('/web/mastra-alerts/connect', { method: 'POST' });
    return { fetch, auth, puts, connect };
  }

  it('connects for an admin of the organization', async () => {
    const { connect, puts } = setup({ orgId: 'org-1', admin: true });
    const response = await connect();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: true });
    expect(puts()).toBe(1);
  });

  it('refuses a non-admin member without calling Platform', async () => {
    const { connect, fetch, auth } = setup({ orgId: 'org-1', admin: false });
    const response = await connect();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'organization_admin_required' });
    expect(auth.isOrganizationAdmin).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses an admin of another org before writing when the Factory is connected elsewhere', async () => {
    const { connect, puts } = setup({ orgId: 'org-2', admin: true, connectedOrgId: 'org-1' });
    expect((await connect()).status).toBe(403);
    expect(puts()).toBe(0);
  });

  it("refuses an admin of another org before writing when the deployment's org is known", async () => {
    const { connect, puts } = setup({ orgId: 'org-2', admin: true });
    expect((await connect()).status).toBe(403);
    expect(puts()).toBe(0);
  });

  it("connects nothing when neither a connection nor the deployment names the Factory's org", async () => {
    const { connect, puts } = setup({ orgId: 'org-2', admin: true, credentialOrgId: 'org-2', deploymentOrgId: '' });
    const response = await connect();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'organization_unknown' });
    expect(puts()).toBe(0);
  });
});
