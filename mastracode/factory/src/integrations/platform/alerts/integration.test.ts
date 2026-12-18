import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IntegrationContext } from '../../base.js';
import { mountApiRoutes } from '../test-utils.js';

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

describe('PlatformAlertsIntegration intake', () => {
  it("lets several projects take slices of the org's alerts by label", () => {
    const integration = new PlatformAlertsIntegration({
      connect: { baseUrl: 'https://api.example', accessToken: 'tok' },
    });
    expect(integration.intake.bindingLabelFilters).toBe(true);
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

describe('PlatformAlertsIntegration connection', () => {
  afterEach(() => vi.restoreAllMocks());

  function setup(response: () => Response) {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response());
    const integration = new PlatformAlertsIntegration({
      connect: { baseUrl: 'https://api.example', accessToken: 'tok', fetch },
    });
    const errors = () => stderr.mock.calls.map(([line]) => String(line)).filter(line => line.includes(' ERROR '));
    return { integration, fetch, errors };
  }

  it('polls a connected answer without logging', async () => {
    const connection = { organizationId: 'org-1', factoryProjectId: 'proj-1', connectedAt: 'now' };
    const { integration, errors } = setup(() => Response.json(connection));

    expect(await integration.connection()).toEqual(connection);
    expect(await integration.connection()).toEqual(connection);
    expect(errors()).toEqual([]);
  });

  // Every sweep asks, so a deployment that is not connected must not log an error every interval.
  it('polls not connected (404) repeatedly without logging an error', async () => {
    const { integration, fetch, errors } = setup(() => Response.json({ error: 'not connected' }, { status: 404 }));

    expect(await integration.connection()).toBeNull();
    expect(await integration.connection()).toBeNull();
    expect(await integration.connection()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(errors()).toEqual([]);
  });

  it('still logs and throws when the connection poll fails with a 500', async () => {
    const { integration, errors } = setup(() => Response.json({ error: 'boom' }, { status: 500 }));

    await expect(integration.connection()).rejects.toMatchObject({ status: 500 });
    await expect(integration.connection()).rejects.toMatchObject({ status: 500 });
    expect(errors()).toHaveLength(2);
    expect(errors()[0]).toContain('Platform API request failed');
    expect(errors()[0]).toContain('/v1/server/alerts/connection');
  });

  it('still logs a 404 from other alert calls', async () => {
    const { integration, errors } = setup(() => Response.json({ error: 'missing' }, { status: 404 }));

    await expect(integration.connect()).rejects.toMatchObject({ status: 404 });
    expect(errors()).toHaveLength(1);
  });
});
