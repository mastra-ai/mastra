import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraServer } from '@mastra/hono';
import { Observability, TestExporter } from '@mastra/observability';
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

/** An app that sends observability to the Platform and reads it back through the reader, served by `@mastra/hono`. */
async function startApp(config: { environment?: string; apiPrefix?: string; project?: MastraProject } = {}) {
  const apiPrefix = config.apiPrefix ?? '/api';
  const mastra = new Mastra({
    logger: false,
    storage: new InMemoryStore(),
    scorers: { always1: createScorer({ id: 'always-1', description: 'Always 1' }).generateScore(() => 1) },
    environment: config.environment ?? 'development',
    observability: new Observability({
      configs: { default: { serviceName: 'reader-test', exporters: [new TestExporter()] } },
      reader: (config.project ?? project()).getObservabilityReader(),
    }),
    server: { apiPrefix },
  });
  const app = new Hono();
  await new MastraServer({ app, mastra, prefix: apiPrefix }).init();
  return { request: (path: string, init?: RequestInit) => app.request(path, init) };
}

let upstream: Awaited<ReturnType<typeof startUpstream>>;

beforeAll(async () => {
  upstream = await startUpstream();
});

afterAll(async () => {
  await upstream.close();
});

beforeEach(() => {
  // The app has no server.auth, so the reader only answers Studio under `mastra dev`.
  vi.stubEnv('MASTRA_DEV', 'true');
  vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', upstream.url);
  vi.stubEnv('MASTRA_CLOUD_TRACES_ENDPOINT', '');
});

afterEach(() => {
  upstream.received.length = 0;
  vi.unstubAllEnvs();
});

describe('getObservabilityReader', () => {
  it("answers a trace list from the project with its credentials and the app's environment", async () => {
    const app = await startApp({ environment: 'staging' });

    const response = await app.request('/api/observability/traces?page=0&perPage=3');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ from: 'platform', path: '/api/observability/traces' });
    expect(upstream.received).toHaveLength(1);
    expect(upstream.received[0]).toMatchObject({
      method: 'GET',
      path: '/api/observability/traces?page=0&perPage=3',
      headers: {
        authorization: `Bearer ${ACCESS_TOKEN}`,
        'x-mastra-project-id': PROJECT_ID,
        'x-mastra-organization-id': ORG_ID,
        'x-mastra-environment': 'staging',
      },
    });
  });

  it('sends the validated query body', async () => {
    const app = await startApp();
    const query = { timeRange: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' } };

    const response = await app.request('/api/observability/spans/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(query),
    });

    expect(response.status).toBe(200);
    expect(upstream.received.map(r => [r.method, r.path])).toEqual([['POST', '/api/observability/spans/query']]);
    expect(JSON.parse(upstream.received[0]!.body)).toEqual({
      ...query,
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
      page: { limit: 100 },
    });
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

  it('refuses to delete traces, which the Platform no longer supports', async () => {
    const app = await startApp();

    const response = await app.request('/api/observability/traces/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ traceIds: ['trace_1'] }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: 'Traces stored on Mastra Platform cannot be deleted through this API.',
    });
    expect(upstream.received).toHaveLength(0);
  });

  // The app's scorers load the trace from local storage, which a reader-only app doesn't have, so the
  // app would answer "Scoring started" and the scoring would fail in the background.
  it('refuses trace scoring instead of starting a run that cannot find the trace', async () => {
    const app = await startApp();

    const response = await app.request('/api/observability/traces/score', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scorerName: 'always-1', targets: [{ traceId: 'trace_1' }] }),
    });

    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      error:
        "Trace scoring isn't supported yet when observability is read from Mastra Platform: the app's scorers can't load traces stored there.",
    });
    expect(upstream.received).toHaveLength(0);
  });

  it("uses the app's server.apiPrefix and the Platform's /api path", async () => {
    const app = await startApp({ apiPrefix: '/mastra' });

    const response = await app.request('/mastra/observability/metrics?metricName=x');

    expect(await response.json()).toEqual({ from: 'platform', path: '/api/observability/metrics' });
    expect(upstream.received.map(r => r.path)).toEqual(['/api/observability/metrics?metricName=x']);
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

describe('getObservabilityReader with missing configuration', () => {
  it('answers 503 naming projectId, and leaves the rest of the app working', async () => {
    vi.stubEnv('MASTRA_PROJECT_ID', '');
    const app = await startApp({ project: new MastraProject({ accessToken: ACCESS_TOKEN }) });

    expect((await app.request('/api/agents')).status).toBe(200);
    const response = await app.request('/api/observability/traces');

    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toContain('projectId is required');
    expect(upstream.received).toHaveLength(0);
  });

  it('answers 503 naming the variables when the endpoint is not a URL', async () => {
    vi.stubEnv('MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT', 'observability.mastra.ai');
    const app = await startApp();

    expect((await app.request('/api/agents')).status).toBe(200);
    const response = await app.request('/api/observability/traces');

    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toContain(
      'MASTRA_CLOUD_TRACES_ENDPOINT or MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT must be a valid URL',
    );
  });
});
