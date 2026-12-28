import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { MastraProject } from '../mastra-platform';
import { MastraPlatformError } from '../provisioning/index';
import { PlatformObservabilitySetupError } from './index';

const ORG = 'org_1';
const TOKEN = 'session-token';
const EXPIRED = 'expired-token';

type Row = Record<string, unknown>;

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  delete process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS;
});

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** Platform API: each project's environments and the region list, as `/v1/regions` serves them. */
async function platformApi(environments: Record<string, Row[] | number>) {
  const requests: Recorded[] = [];
  const { url } = await listen((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    requests.push({
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: req.headers,
    });
    if (![`Bearer ${TOKEN}`, `Bearer ${EXPIRED}`].includes(req.headers.authorization ?? '')) {
      return send(res, 401, { error: 'Unauthorized' });
    }
    if (parsed.pathname === '/v1/regions') {
      return send(res, 200, {
        regions: [
          { code: 'pdx', name: 'US West', observabilityRegion: 'us' },
          { code: 'iad', name: 'US East', observabilityRegion: 'us' },
          { code: 'ams', name: 'EU West', observabilityRegion: 'eu' },
          { code: 'sin', name: 'Singapore', observabilityRegion: 'apac' },
        ],
      });
    }
    const match = parsed.pathname.match(/^\/v1\/projects\/([^/]+)\/environments$/);
    const listed = match ? environments[decodeURIComponent(match[1]!)] : undefined;
    if (listed === undefined) return send(res, 404, { error: 'Project not found' });
    if (typeof listed === 'number') return send(res, listed, { detail: 'Environments are unavailable' });
    return send(res, 200, { environments: listed });
  });
  return { url, requests };
}

const environment = (id: string, name: string, type: string, region: string | null, createdAt: string): Row => ({
  id,
  projectId: 'ignored',
  name,
  slug: name,
  type,
  branch: null,
  region,
  instanceUrl: null,
  customServerUrl: null,
  envVars: null,
  managedEnvVarNames: [],
  createdAt,
});

/**
 * A stand-in for the regional observability query service (mobs-query). Like the real one, it
 * authenticates the bearer token, reads only projects verified for the caller's organization,
 * requires `X-Mastra-Project-Id` (without it the real service widens to the whole organization;
 * this fixture refuses instead so a missing header fails loudly), filters with flat query params,
 * matches `environment` exactly, and streams `{ pagination, spans }` / `{ spans }` / `{ span }`.
 */
async function queryService(
  rowsByProject: Record<string, { spans: Row[]; logs: Row[]; scores?: Row[] }>,
  access: string[],
) {
  const requests: Recorded[] = [];
  let hold: Promise<void> | undefined;
  const disconnects: string[] = [];
  const { url } = await listen(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://localhost');
    requests.push({
      method: req.method ?? 'GET',
      path: parsed.pathname,
      query: parsed.searchParams,
      headers: req.headers,
    });
    const auth = req.headers.authorization;
    if (auth === `Bearer ${EXPIRED}`) return send(res, 401, { error: 'Session expired' });
    if (auth !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'Unauthorized' });
    const project = req.headers['x-mastra-project-id'];
    if (typeof project !== 'string') return send(res, 400, { error: 'fixture: project header missing' });
    if (req.headers['x-mastra-organization-id'] !== ORG || !access.includes(project)) {
      return send(res, 403, { error: 'Project access denied' });
    }
    if (hold) {
      res.on('close', () => {
        if (!res.writableEnded) disconnects.push(parsed.pathname);
      });
      await hold;
      if (res.destroyed) return;
    }
    const data = rowsByProject[project] ?? { spans: [], logs: [] };
    const query: Row = {};
    for (const [key, value] of parsed.searchParams) {
      query[key] = value.startsWith('{') || value.startsWith('[') ? JSON.parse(value) : value;
    }
    const { page = '0', perPage = '25', field: _f, direction: _d, ...filters } = query as Record<string, unknown>;
    const pageNumber = Number(page);
    const size = Number(perPage);
    const matches = (row: Row, dateKey: string) =>
      Object.entries(filters).every(([key, value]) => {
        if (key === dateKey && value && typeof value === 'object') {
          const range = value as { start?: string; end?: string };
          const at = Date.parse(String(row[dateKey]));
          return (!range.start || at >= Date.parse(range.start)) && (!range.end || at <= Date.parse(range.end));
        }
        return row[key] === value;
      });
    const paged = (list: Row[]) => ({
      pagination: {
        total: list.length,
        page: pageNumber,
        perPage: size,
        hasMore: (pageNumber + 1) * size < list.length,
      },
      rows: list.slice(pageNumber * size, (pageNumber + 1) * size),
    });

    if (parsed.pathname === '/api/observability/traces') {
      const roots = data.spans.filter(span => span.parentSpanId === null && matches(span, 'startedAt'));
      const { pagination, rows } = paged(roots);
      return send(res, 200, { pagination, spans: rows });
    }
    if (parsed.pathname === '/api/observability/logs') {
      const { pagination, rows } = paged(data.logs.filter(log => matches(log, 'timestamp')));
      return send(res, 200, { pagination, logs: rows });
    }
    if (parsed.pathname === '/api/observability/scores') {
      const { pagination, rows } = paged((data.scores ?? []).filter(score => matches(score, 'timestamp')));
      return send(res, 200, { pagination, scores: rows });
    }
    const light = parsed.pathname.match(/^\/api\/observability\/traces\/([^/]+)\/light$/);
    if (light) {
      const spans = data.spans.filter(span => span.traceId === light[1]);
      if (spans.length === 0) return send(res, 404, { error: 'Trace not found' });
      return send(res, 200, {
        traceId: light[1],
        projectId: project,
        spans: spans.map(({ input: _i, output: _o, attributes: _a, metadata: _m, ...timeline }) => timeline),
      });
    }
    const span = parsed.pathname.match(/^\/api\/observability\/traces\/([^/]+)\/spans\/([^/]+)$/);
    if (span) {
      const found = data.spans.find(row => row.traceId === span[1] && row.spanId === span[2]);
      if (!found) return send(res, 404, { error: 'Span not found' });
      return send(res, 200, { span: found });
    }
    return send(res, 404, { error: 'Not found' });
  });
  return {
    url,
    requests,
    disconnects,
    holdRequests() {
      let release!: () => void;
      hold = new Promise(resolve => (release = resolve));
      return () => {
        hold = undefined;
        release();
      };
    },
  };
}

const span = (traceId: string, spanId: string, parentSpanId: string | null, extra: Row = {}): Row => ({
  traceId,
  spanId,
  parentSpanId,
  name: `${spanId} span`,
  spanType: parentSpanId ? 'tool_call' : 'agent_run',
  isEvent: false,
  startedAt: '2026-12-10T10:00:00.000Z',
  endedAt: '2026-12-10T10:00:01.500Z',
  error: null,
  entityType: 'agent',
  entityId: 'agent_support',
  entityName: 'Support',
  environment: null,
  runId: `run-${traceId}`,
  threadId: 'thread-1',
  resourceId: 'user-1',
  input: { question: `input of ${spanId}` },
  output: { answer: `output of ${spanId}` },
  attributes: { model: 'gpt-5.4' },
  metadata: null,
  ...extra,
});

const projectA = {
  spans: [
    span('trace-a1', 'root-a1', null, { environment: 'production', startedAt: '2026-12-11T09:00:00.000Z' }),
    span('trace-a1', 'tool-a1', 'root-a1', { environment: 'production' }),
    span('trace-a2', 'root-a2', null, { environment: 'staging', error: { message: 'boom' } }),
    // A managed agent run: no environment dimension.
    span('trace-a3', 'root-a3', null, { environment: null, runId: 'run-managed', endedAt: null }),
    span('trace-a3', 'orphan-a3', 'missing-parent'),
  ],
  logs: [
    {
      logId: 'log-1',
      timestamp: '2026-12-11T09:00:00.500Z',
      level: 'info',
      message: 'calling tool',
      traceId: 'trace-a1',
      spanId: 'tool-a1',
      environment: 'production',
    },
    {
      logId: 'log-2',
      timestamp: '2026-12-11T09:00:00.700Z',
      level: 'error',
      message: 'staging failure',
      traceId: 'trace-a2',
      environment: 'staging',
    },
  ],
  scores: [
    {
      scoreId: 'score-1',
      timestamp: '2026-12-11T09:00:02.000Z',
      traceId: 'trace-a2',
      spanId: 'root-a2',
      scorerId: 'relevancy',
      scorerName: 'Answer relevancy',
      score: 0.2,
      reason: 'Answered a different question.',
      entityType: 'agent',
      entityName: 'Support',
      environment: 'staging',
    },
    // A score the service returned without a usable value.
    { scoreId: 'score-2', timestamp: 'not a date', scorerId: 'relevancy', score: 'high', environment: 'staging' },
    { scoreId: 'score-3', scorerId: 'relevancy', score: 0.9, traceId: 'trace-a1', environment: 'production' },
  ],
};
const projectB = {
  spans: [span('trace-b1', 'root-b1', null, { name: 'PRIVATE project B run', environment: 'production' })],
  logs: [{ logId: 'log-b', timestamp: '2026-12-11T09:00:00.000Z', level: 'info', message: 'PRIVATE B log' }],
};

const regionalEnvironments = [
  environment('env-staging', 'staging', 'staging', 'pdx', '2026-01-01T00:00:00.000Z'),
  environment('env-production', 'production', 'production', 'ams', '2026-06-01T00:00:00.000Z'),
];

async function regionalSetup(environments: Record<string, Row[] | number> = { 'proj-a': regionalEnvironments }) {
  const api = await platformApi(environments);
  const us = await queryService({ 'proj-a': projectA, 'proj-b': projectB }, ['proj-a', 'proj-b']);
  const eu = await queryService({ 'proj-a': projectA, 'proj-b': projectB }, ['proj-a', 'proj-b']);
  const project = (projectId = 'proj-a', extra: Partial<ConstructorParameters<typeof MastraProject>[0]> = {}) =>
    new MastraProject({
      accessToken: TOKEN,
      organizationId: ORG,
      projectId,
      apiUrl: api.url,
      observabilityEndpoints: { us: us.url, eu: eu.url },
      ...extra,
    });
  return { api, us, eu, project };
}

describe('project observability region', () => {
  it('queries the production environment’s region for every environment filter', async () => {
    const { us, eu, project } = await regionalSetup();

    const all = await project().getObservability();
    const staging = await project().getObservability({ environmentId: 'env-staging' });

    expect(all.region).toBe('eu');
    expect(staging.region).toBe('eu');
    expect(staging.environment).toEqual({ id: 'env-staging', name: 'staging' });
    const stagingTraces = await staging.listTraces();
    expect(stagingTraces.items.map(trace => trace.traceId)).toEqual(['trace-a2']);
    const allTraces = await all.listTraces();
    expect(allTraces.items.map(trace => trace.traceId)).toEqual(['trace-a1', 'trace-a2', 'trace-a3']);

    expect(us.requests).toHaveLength(0);
    expect(eu.requests.map(request => request.query.get('environment'))).toEqual(['staging', null]);
  });

  it('uses the oldest environment when there is no production environment, whatever the listing order', async () => {
    const { us, eu, project } = await regionalSetup({
      'proj-a': [
        environment('env-new', 'preview', 'preview', 'pdx', '2026-09-01T00:00:00.000Z'),
        environment('env-old', 'qa', 'preview', 'ams', '2026-02-01T00:00:00.000Z'),
      ],
    });

    const observability = await project().getObservability();
    await observability.listTraces();

    expect(observability.region).toBe('eu');
    expect(eu.requests).toHaveLength(1);
    expect(us.requests).toHaveLength(0);
  });

  it('reads a project without environments from the us region, as the Platform stores its spans there', async () => {
    const { us, eu, api, project } = await regionalSetup({ 'proj-a': [] });

    const observability = await project().getObservability();
    await observability.listTraces();

    expect(observability.region).toBe('us');
    expect(us.requests).toHaveLength(1);
    expect(eu.requests).toHaveLength(0);
    expect(api.requests.map(request => request.path)).toEqual(['/v1/projects/proj-a/environments']);
  });

  it('places other listed regions in us, as the Platform’s query service does, when no endpoint names them', async () => {
    const { us, project } = await regionalSetup({
      'proj-a': [environment('env-sg', 'production', 'production', 'sin', '2026-01-01T00:00:00.000Z')],
    });

    const observability = await project().getObservability();

    expect(observability.region).toBe('us');
    expect(observability.endpoint).toBe(us.url);
  });

  it('queries an endpoint configured for the project’s exact region, as deploys export there', async () => {
    const apac = await queryService({ 'proj-a': projectA }, ['proj-a']);
    const { us, project } = await regionalSetup({
      'proj-a': [environment('env-sg', 'production', 'production', 'sin', '2026-01-01T00:00:00.000Z')],
    });

    const observability = await project('proj-a', {
      observabilityEndpoints: { us: us.url, apac: apac.url },
    }).getObservability();
    await observability.listTraces();

    expect(observability.region).toBe('apac');
    expect(observability.endpoint).toBe(apac.url);
    expect(apac.requests.length).toBeGreaterThan(0);
    expect(us.requests).toHaveLength(0);
  });

  it('refuses an unlisted region instead of guessing, and sends no query', async () => {
    const { us, eu, project } = await regionalSetup({
      'proj-a': [environment('env-x', 'production', 'production', 'mars-1', '2026-01-01T00:00:00.000Z')],
    });

    const failure = await project()
      .getObservability()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlatformObservabilitySetupError);
    expect(failure).toMatchObject({ problem: 'unknown_region', region: 'mars-1' });
    expect(us.requests).toHaveLength(0);
    expect(eu.requests).toHaveLength(0);
  });

  it('refuses when no environment can be shown to be oldest', async () => {
    const { us, eu, project } = await regionalSetup({
      'proj-a': [
        environment('env-1', 'one', 'preview', 'pdx', 'not a date'),
        environment('env-2', 'two', 'preview', 'ams', '2026-01-01T00:00:00.000Z'),
      ],
    });

    await expect(project().getObservability()).rejects.toMatchObject({ problem: 'region_undetermined' });
    expect([...us.requests, ...eu.requests]).toHaveLength(0);
  });

  it('fails when environment discovery fails, without querying any region', async () => {
    const { us, eu, project } = await regionalSetup({ 'proj-a': 403 });

    const failure = await project()
      .getObservability()
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MastraPlatformError);
    expect(failure).not.toBeInstanceOf(PlatformObservabilitySetupError);
    expect((failure as MastraPlatformError).status).toBe(403);
    expect([...us.requests, ...eu.requests]).toHaveLength(0);
  });

  it('reports a missing endpoint for the project’s region rather than using another region', async () => {
    const { us, eu, project } = await regionalSetup();

    const failure = await project('proj-a', { observabilityEndpoints: { us: us.url } })
      .getObservability()
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ problem: 'missing_endpoint', region: 'eu' });
    expect([...us.requests, ...eu.requests]).toHaveLength(0);
  });

  it('reports missing configuration before contacting the Platform', async () => {
    const { api, project } = await regionalSetup();

    await expect(project('proj-a', { observabilityEndpoints: undefined }).getObservability()).rejects.toMatchObject({
      problem: 'missing_endpoint',
    });
    expect(api.requests).toHaveLength(0);
  });

  it('reads the endpoint map from MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS', async () => {
    const { eu, project } = await regionalSetup();
    process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS = JSON.stringify({ EU: `${eu.url}/` });

    const observability = await project('proj-a', { observabilityEndpoints: undefined }).getObservability();

    expect(observability.endpoint).toBe(eu.url);
  });

  it('uses the production Platform’s own endpoints when it is the API and none are configured', async () => {
    const { api, project } = await regionalSetup();
    // The production API's origin, answered by the fake Platform.
    const production = 'https://platform.mastra.ai';
    const fetchVia: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      if (!request.url.startsWith(`${production}/`)) throw new Error(`Unexpected request to ${request.url}`);
      return fetch(new Request(`${api.url}${request.url.slice(production.length)}`, request));
    };

    const observability = await project('proj-a', {
      apiUrl: production,
      observabilityEndpoints: undefined,
      fetch: fetchVia,
    }).getObservability();

    expect(observability.region).toBe('eu');
    expect(observability.endpoint).toBe('https://observability.eu.mastra.ai');
  });

  it('rejects unsafe endpoints', async () => {
    const { project } = await regionalSetup();
    const attempt = (url: string) =>
      project('proj-a', { observabilityEndpoints: { eu: url } })
        .getObservability()
        .catch((error: unknown) => error);

    await expect(attempt('http://observability.example.com')).resolves.toMatchObject({ problem: 'invalid_endpoint' });
    await expect(attempt('https://user:pass@observability.example.com')).resolves.toMatchObject({
      problem: 'invalid_endpoint',
    });
    await expect(attempt('https://observability.example.com/?token=x')).resolves.toMatchObject({
      problem: 'invalid_endpoint',
    });
  });

  it('refuses an environment from another project', async () => {
    const { project } = await regionalSetup();

    await expect(project().getObservability({ environmentId: 'env-elsewhere' })).rejects.toMatchObject({
      problem: 'unknown_environment',
    });
  });
});

describe('scoped trace and log reads', () => {
  it('scopes every list, page and detail request to the project and organization', async () => {
    const { eu, project } = await regionalSetup();
    const observability = await project().getObservability();

    const first = await observability.listTraces({ perPage: 2 });
    const second = await observability.listTraces({ perPage: 2, page: 1 });
    await observability.getTrace('trace-a1');
    await observability.getSpan('trace-a1', 'tool-a1');
    await observability.listLogs();

    expect(first).toMatchObject({ page: 0, perPage: 2, total: 3, hasMore: true });
    expect(second.items.map(trace => trace.traceId)).toEqual(['trace-a3']);
    expect(second.hasMore).toBe(false);
    expect(eu.requests).toHaveLength(5);
    for (const request of eu.requests) {
      expect(request.headers['x-mastra-project-id']).toBe('proj-a');
      expect(request.headers['x-mastra-organization-id']).toBe(ORG);
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('never returns another project’s rows to a credential that can read both', async () => {
    const { project } = await regionalSetup({ 'proj-a': regionalEnvironments, 'proj-b': regionalEnvironments });
    const a = await project('proj-a').getObservability();
    const b = await project('proj-b').getObservability();

    const aTraces = await a.listTraces();
    const aLogs = await a.listLogs();

    expect(JSON.stringify(aTraces)).not.toContain('PRIVATE');
    expect(JSON.stringify(aLogs)).not.toContain('PRIVATE');
    await expect(a.getTrace('trace-b1')).rejects.toMatchObject({ status: 404 });
    expect((await b.listTraces()).items.map(trace => trace.name)).toEqual(['PRIVATE project B run']);
  });

  it('maps filters onto the service’s fields', async () => {
    const { eu, project } = await regionalSetup();
    const observability = await project().getObservability();

    const failed = await observability.listTraces({ status: 'error' });
    await observability.listTraces({
      agentId: 'agent_support',
      runId: 'run-trace-a1',
      threadId: 'thread-1',
      startedAfter: '2026-12-11T00:00:00.000Z',
    });

    expect(failed.items).toHaveLength(0); // the fixture stores no status column; the service derives it
    const query = eu.requests[1]!.query;
    expect(query.get('entityType')).toBe('agent');
    expect(query.get('entityId')).toBe('agent_support');
    expect(query.get('runId')).toBe('run-trace-a1');
    expect(query.get('threadId')).toBe('thread-1');
    expect(JSON.parse(query.get('startedAt')!)).toEqual({ start: '2026-12-11T00:00:00.000Z' });
    expect(query.get('field')).toBe('startedAt');
    expect(query.get('direction')).toBe('DESC');
  });

  it('builds the timeline from light spans and loads payloads only for the selected span', async () => {
    const { eu, project } = await regionalSetup();
    const observability = await project().getObservability();

    const timeline = await observability.getTrace('trace-a3');
    const detail = await observability.getSpan('trace-a3', 'orphan-a3');

    expect(timeline.spans.map(({ spanId, parentSpanId, status }) => ({ spanId, parentSpanId, status }))).toEqual([
      { spanId: 'root-a3', parentSpanId: null, status: 'running' },
      { spanId: 'orphan-a3', parentSpanId: 'missing-parent', status: 'success' },
    ]);
    expect(timeline.spans[0]).not.toHaveProperty('input');
    expect(timeline.spans[0]!.durationMs).toBeNull();
    expect(timeline.spans[1]!.durationMs).toBe(1500);
    expect(detail.input).toEqual({ question: 'input of orphan-a3' });
    expect(detail.output).toEqual({ answer: 'output of orphan-a3' });
    expect(eu.requests.map(request => request.path)).toEqual([
      '/api/observability/traces/trace-a3/light',
      '/api/observability/traces/trace-a3/spans/orphan-a3',
    ]);
  });

  it('follows a managed-agent run across environments when asked, without the selected filter', async () => {
    const { project } = await regionalSetup();
    const production = await project().getObservability({ environmentId: 'env-production' });

    const filtered = await production.listTraces({ runId: 'run-managed' });
    const followed = await production.listTraces({ runId: 'run-managed', allEnvironments: true });
    const byId = await production.getTrace('trace-a3');

    expect(filtered.items).toHaveLength(0);
    expect(followed.items.map(trace => trace.traceId)).toEqual(['trace-a3']);
    expect(byId.spans).toHaveLength(2);
  });

  it('keeps the environment filter on logs', async () => {
    const { eu, project } = await regionalSetup();
    const staging = await project().getObservability({ environmentId: 'env-staging' });

    const logs = await staging.listLogs({ level: 'error' });

    expect(logs.items.map(log => log.message)).toEqual(['staging failure']);
    expect(eu.requests[0]!.query.get('environment')).toBe('staging');
    expect(eu.requests[0]!.query.get('level')).toBe('error');
  });

  it('lists scores on the handle’s environment, mapping filters and keeping unusable values null', async () => {
    const { eu, project } = await regionalSetup();
    const staging = await project().getObservability({ environmentId: 'env-staging' });

    const scores = await staging.listScores({ entityName: 'Support', perPage: 10 });
    await staging.listScores({ traceId: 'trace-a2', scorerId: 'relevancy', after: '2026-12-11T00:00:00.000Z' });

    expect(scores.items).toEqual([
      {
        scoreId: 'score-1',
        timestamp: '2026-12-11T09:00:02.000Z',
        traceId: 'trace-a2',
        spanId: 'root-a2',
        scorerId: 'relevancy',
        scorerName: 'Answer relevancy',
        score: 0.2,
        reason: 'Answered a different question.',
        entityType: 'agent',
        entityName: 'Support',
        environment: 'staging',
      },
    ]);
    const all = await staging.listScores({ allEnvironments: true });
    expect(all.items.map(score => [score.scoreId, score.score, score.timestamp])).toEqual([
      ['score-1', 0.2, '2026-12-11T09:00:02.000Z'],
      ['score-2', null, null],
      ['score-3', 0.9, null],
    ]);
    const [first, second] = eu.requests;
    expect(first!.path).toBe('/api/observability/scores');
    expect(first!.headers['x-mastra-project-id']).toBe('proj-a');
    expect(first!.query.get('environment')).toBe('staging');
    expect(first!.query.get('entityName')).toBe('Support');
    expect(first!.query.get('perPage')).toBe('10');
    expect(first!.query.get('field')).toBe('timestamp');
    expect(second!.query.get('traceId')).toBe('trace-a2');
    expect(second!.query.get('scorerId')).toBe('relevancy');
    expect(JSON.parse(second!.query.get('timestamp')!)).toEqual({ start: '2026-12-11T00:00:00.000Z' });
    await expect(staging.listScores({ traceId: '../x' })).rejects.toThrow(/traceId/);
  });

  it('reports a refused project and an expired credential with their status', async () => {
    const api = await platformApi({ 'proj-c': regionalEnvironments });
    const eu = await queryService({}, ['proj-a']);
    const options = { organizationId: ORG, apiUrl: api.url, observabilityEndpoints: { eu: eu.url } };

    const denied = await new MastraProject({ ...options, accessToken: TOKEN, projectId: 'proj-c' }).getObservability();
    await expect(denied.listTraces()).rejects.toMatchObject({ name: 'MastraPlatformError', status: 403 });

    // A session that the query service refuses as expired (the Platform API answered first).
    const expired = await new MastraProject({
      ...options,
      accessToken: EXPIRED,
      projectId: 'proj-c',
    }).getObservability();
    await expect(expired.listTraces()).rejects.toMatchObject({ status: 401 });
  });

  it('sends every request through the configured fetch', async () => {
    const { project } = await regionalSetup();
    const seen: string[] = [];
    const observability = await project('proj-a', {
      fetch: (input, init) => {
        seen.push(new URL(String(input)).pathname);
        return fetch(input, init);
      },
    }).getObservability();

    await observability.listTraces();
    await observability.getTrace('trace-a1');

    expect(seen).toEqual([
      '/v1/projects/proj-a/environments',
      '/v1/regions',
      '/api/observability/traces',
      '/api/observability/traces/trace-a1/light',
    ]);
  });

  it('cancels an in-flight read when its signal aborts', async () => {
    const { eu, project } = await regionalSetup();
    const observability = await project().getObservability();
    const release = eu.holdRequests();
    const controller = new AbortController();

    const pending = observability.listTraces({ signal: controller.signal });
    await expect.poll(() => eu.requests.length).toBe(1);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => eu.disconnects).toEqual(['/api/observability/traces']);
    release();
  });

  it('does not follow a redirect, so the credential never reaches its target', async () => {
    const target: Recorded[] = [];
    const { url: targetUrl } = await listen((req, res) => {
      target.push({
        method: req.method ?? 'GET',
        path: req.url ?? '',
        query: new URLSearchParams(),
        headers: req.headers,
      });
      send(res, 200, { pagination: { total: 0, page: 0, perPage: 25, hasMore: false }, spans: [] });
    });
    const { url: redirecting } = await listen((_req, res) => {
      res.writeHead(307, { location: `${targetUrl}/api/observability/traces` });
      res.end();
    });
    const api = await platformApi({ 'proj-a': [] });
    const observability = await new MastraProject({
      accessToken: TOKEN,
      organizationId: ORG,
      projectId: 'proj-a',
      apiUrl: api.url,
      observabilityEndpoints: { us: redirecting },
    }).getObservability();

    await expect(observability.listTraces()).rejects.toThrow();
    expect(target).toHaveLength(0);
  });

  it('rejects IDs that would change the request path, before sending anything', async () => {
    const { eu, project } = await regionalSetup();
    const observability = await project().getObservability();

    await expect(observability.getTrace('../logs')).rejects.toThrow(TypeError);
    await expect(observability.getSpan('trace-a1', 'a/b')).rejects.toThrow(TypeError);
    await expect(observability.listTraces({ perPage: 1000 })).rejects.toThrow(TypeError);
    expect(eu.requests).toHaveLength(0);
  });
});
