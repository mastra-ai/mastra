import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraServer } from '@mastra/hono';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraProject } from '../index';

const PROJECT_ID = 'proj_obs';
const ORG_ID = 'org_obs';
const ACCESS_TOKEN = 'project-token';

type Received = { method: string; path: string; headers: Record<string, string>; body: string };

/**
 * A stand-in for the Platform's observability query service: it records each request and answers
 * every route with gzip, as the real service does.
 */
async function startUpstream() {
  const received: Received[] = [];
  const app = new Hono();
  app.all('*', async c => {
    const url = new URL(c.req.url);
    received.push({
      method: c.req.method,
      path: `${url.pathname}${url.search}`,
      headers: Object.fromEntries(c.req.raw.headers),
      body: await c.req.text(),
    });
    const body = gzipSync(JSON.stringify({ from: 'platform', path: url.pathname }));
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': `${body.length}` },
    });
  });
  const server = await new Promise<ServerType>(resolve => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

const project = () => new MastraProject({ accessToken: ACCESS_TOKEN, projectId: PROJECT_ID, organizationId: ORG_ID });

/** A local app with its own observability storage and the middleware, served by `@mastra/hono`. */
async function startApp(config: { environment?: string; apiPrefix?: string; project?: MastraProject } = {}) {
  const apiPrefix = config.apiPrefix ?? '/api';
  const mastra = new Mastra({
    logger: false,
    storage: new InMemoryStore(),
    ...(config.environment ? { environment: config.environment } : {}),
    server: { apiPrefix, middleware: [(config.project ?? project()).getObservabilityMiddleware()] },
  });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: apiPrefix }).init();
  return { mastra, request: (path: string, init?: RequestInit) => app.request(path, init) };
}

let upstream: Awaited<ReturnType<typeof startUpstream>>;

beforeAll(async () => {
  upstream = await startUpstream();
});

afterAll(async () => {
  await upstream.close();
});

beforeEach(() => {
  vi.stubEnv('MASTRA_DEV', 'true');
  vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', upstream.url);
  vi.stubEnv('MASTRA_CLOUD_TRACES_ENDPOINT', '');
});

afterEach(() => {
  upstream.received.length = 0;
  vi.unstubAllEnvs();
});

describe('getObservabilityMiddleware under mastra dev', () => {
  it("answers a trace list from the project with its credentials and the app's environment", async () => {
    const app = await startApp();

    const response = await app.request('/api/observability/traces?page=0&perPage=3');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(await response.json()).toEqual({ from: 'platform', path: '/api/observability/traces' });
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]).toMatchObject({
      method: 'GET',
      path: '/api/observability/traces?page=0&perPage=3',
      headers: {
        authorization: `Bearer ${ACCESS_TOKEN}`,
        'x-mastra-project-id': PROJECT_ID,
        'x-mastra-organization-id': ORG_ID,
        // `mastra dev` runs as the development environment, which its spans carry.
        'x-mastra-environment': 'development',
      },
    });
  });

  it('forwards query bodies and the capabilities Studio checks first', async () => {
    const app = await startApp();
    const query = JSON.stringify({ filters: { status: 'error' }, pagination: { page: 0, perPage: 10 } });

    await app.request('/api/observability/traces/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: query,
    });
    await app.request('/api/observability/capabilities');

    expect(upstream.received.map(r => [r.method, r.path])).toEqual([
      ['POST', '/api/observability/traces/query'],
      ['GET', '/api/observability/capabilities'],
    ]);
    expect(upstream.received[0]!.body).toBe(query);
    expect(upstream.received[0]!.headers['content-type']).toBe('application/json');
  });

  it("sends the project's token, never the caller's authorization or cookies", async () => {
    const app = await startApp();

    await app.request('/api/observability/scores', {
      headers: { authorization: 'Bearer caller-token', cookie: 'session=caller' },
    });

    expect(upstream.received[0]!.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(upstream.received[0]!.headers.cookie).toBeUndefined();
  });

  it.each([
    ['DELETE', '/api/observability/traces/trace_1'],
    ['POST', '/api/observability/traces/delete'],
  ])('refuses %s %s, which the Platform no longer supports', async (method, path) => {
    const app = await startApp();

    const response = await app.request(path, { method });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: 'Traces stored on Mastra Platform cannot be deleted through this API.',
    });
    expect(upstream.received).toHaveLength(0);
  });

  it("forwards observability routes the Platform adds, and passes on the Platform's answer", async () => {
    const app = await startApp();

    const response = await app.request('/api/observability/some/new-route?x=1', { method: 'PATCH', body: '{}' });

    expect(await response.json()).toEqual({ from: 'platform', path: '/api/observability/some/new-route' });
    expect(upstream.received[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/observability/some/new-route?x=1',
      body: '{}',
      headers: { authorization: `Bearer ${ACCESS_TOKEN}`, 'x-mastra-project-id': PROJECT_ID },
    });
  });

  it("leaves other routes to the app's own handlers", async () => {
    const app = await startApp();

    const response = await app.request('/api/agents');

    expect(response.status).toBe(200);
    expect(upstream.received).toHaveLength(0);
  });

  it("uses the app's server.apiPrefix and the Platform's /api path", async () => {
    const app = await startApp({ apiPrefix: '/mastra' });

    const response = await app.request('/mastra/observability/metrics');
    await app.request('/api/observability/metrics');

    expect(await response.json()).toEqual({ from: 'platform', path: '/api/observability/metrics' });
    expect(upstream.received.map(r => r.path)).toEqual(['/api/observability/metrics']);
  });

  it('reads the environment the app sets', async () => {
    const app = await startApp({ environment: 'staging' });

    await app.request('/api/observability/traces');

    expect(upstream.received[0]!.headers['x-mastra-environment']).toBe('staging');
  });

  it('uses https://observability.mastra.ai when MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT is unset', async () => {
    vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', '');
    const urls: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json({ ok: true });
    }) as typeof globalThis.fetch;
    const app = await startApp({
      project: new MastraProject({ accessToken: ACCESS_TOKEN, projectId: PROJECT_ID, fetch }),
    });

    await app.request('/api/observability/logs?page=1');

    expect(urls).toEqual(['https://observability.mastra.ai/api/observability/logs?page=1']);
  });

  it('reads the legacy MASTRA_CLOUD_TRACES_ENDPOINT first, as the exporter does', async () => {
    vi.stubEnv('MASTRA_CLOUD_TRACES_ENDPOINT', `${upstream.url}/projects/${PROJECT_ID}/ai/traces/publish`);
    vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', 'http://127.0.0.1:9');
    const app = await startApp();

    const response = await app.request('/api/observability/traces');

    expect(response.status).toBe(200);
    expect(upstream.received.map(r => r.path)).toEqual(['/api/observability/traces']);
  });

  it("answers 502 naming the host when the Platform can't be reached", async () => {
    const down = await startUpstream();
    await down.close();
    vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', down.url);
    const app = await startApp();

    const response = await app.request('/api/observability/traces');

    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: string }).error).toContain(
      `Couldn't reach Mastra Platform observability at ${down.url}`,
    );
  });
});

describe("getObservabilityMiddleware only answers this machine's Studio", () => {
  it.each(['GET', 'DELETE'])('refuses a %s from another web page', async method => {
    const app = await startApp();

    const response = await app.request('/api/observability/scores', {
      method,
      headers: { origin: 'https://evil.example' },
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Cross-origin observability requests are not allowed' });
    expect(upstream.received).toHaveLength(0);
  });

  it('refuses a page on another localhost port', async () => {
    const app = await startApp();

    const response = await app.request('/api/observability/traces', { headers: { origin: 'http://localhost:3000' } });

    expect(response.status).toBe(403);
    expect(upstream.received).toHaveLength(0);
  });

  it('refuses a host name that only resolves to this machine', async () => {
    const app = await startApp();

    const response = await app.request('http://evil.example:4111/api/observability/traces');

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'The Platform observability proxy is only available on loopback hosts',
    });
    expect(upstream.received).toHaveLength(0);
  });

  it('answers Studio on the same origin', async () => {
    const app = await startApp();

    const response = await app.request('http://127.0.0.1:4111/api/observability/traces', {
      headers: { origin: 'http://127.0.0.1:4111' },
    });

    expect(response.status).toBe(200);
    expect(upstream.received).toHaveLength(1);
  });
});

describe('getObservabilityMiddleware with missing configuration', () => {
  it('keeps the rest of the app working without a project ID and names it on observability routes', async () => {
    vi.stubEnv('MASTRA_PROJECT_ID', '');
    const app = await startApp({ project: new MastraProject({ accessToken: ACCESS_TOKEN }) });

    const agents = await app.request('/api/agents');
    const traces = await app.request('/api/observability/traces');

    expect(agents.status).toBe(200);
    expect(traces.status).toBe(503);
    expect(((await traces.json()) as { error: string }).error).toContain('projectId is required');
    expect(upstream.received).toHaveLength(0);
  });

  it('keeps the rest of the app working when the endpoint is not a URL', async () => {
    vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', 'eu.observability.example.com');
    const app = await startApp();

    const agents = await app.request('/api/agents');
    const traces = await app.request('/api/observability/traces');

    expect(agents.status).toBe(200);
    expect(traces.status).toBe(503);
    expect(((await traces.json()) as { error: string }).error).toContain(
      'MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT must be a valid URL',
    );
  });
});

describe('getObservabilityMiddleware outside mastra dev', () => {
  it("leaves observability to the app's own storage and warns once", async () => {
    vi.stubEnv('MASTRA_DEV', '');
    const app = await startApp();
    const warn = vi.spyOn(app.mastra.getLogger(), 'warn');

    const first = await app.request('/api/observability/traces');
    await app.request('/api/observability/traces');

    expect(first.status).toBe(200);
    expect(await first.json()).not.toHaveProperty('from');
    expect(upstream.received).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('only runs under `mastra dev`');
  });
});
