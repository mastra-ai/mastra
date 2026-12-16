import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSmokeTests } from '../../scripts/smoke-test/runner.js';

// The Workday smoke scenario runs against a real HTTP server standing in for
// the Mastra platform. Workday has no sandbox-safe bootstrap, and the single
// write (submit_time_off_request) files a business process the toolset cannot
// cancel, so these lock down that a default run only sends the write with a
// synthetic worker id, and that the opt-in path reports the leaked request.

const TENANT = 'acme_tenant';

const connection = {
  id: 'workday_test',
  integrationId: 'workday-oauth',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: null,
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'workday-oauth',
  provider: 'workday-oauth',
  displayName: 'Workday',
  logoUrl: '',
  authType: 'OAUTH2_CC',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

/**
 * Answers just enough of the Workday REST surface for every read in the
 * scenario to succeed with one worker, one organization, one supervisory
 * organization, one job posting, and one time-off entry.
 */
function answer(method: string | undefined, path: string): { status: number; body?: unknown } {
  if (method === 'POST' && path.endsWith('/requestTimeOff')) {
    if (path.includes('mastra-smoke')) {
      // The synthetic probe id is not a valid WID; Workday rejects it.
      return { status: 400, body: { error: 'invalid worker id' } };
    }
    return {
      status: 200,
      body: {
        businessProcessParameters: {
          overallBusinessProcess: { id: 'bp1', descriptor: 'Absence Request' },
          overallStatus: 'In Progress',
        },
      },
    };
  }
  if (method !== 'GET') return { status: 404, body: { error: 'not found' } };
  const routes: Array<[RegExp, unknown]> = [
    [/\/common\/v1\/[^/]+\/workers$/, { total: 1, data: [{ id: 'w1', descriptor: 'Ada Lovelace' }] }],
    [/\/common\/v1\/[^/]+\/workers\/w1$/, { id: 'w1', descriptor: 'Ada Lovelace' }],
    [/\/compensation\/v2\/[^/]+\/workers\/w1$/, { id: 'w1', descriptor: 'Ada Lovelace' }],
    [/\/absenceManagement\/v4\/[^/]+\/balances$/, { total: 0, data: [] }],
    [
      /\/absenceManagement\/v4\/[^/]+\/workers\/w1\/timeOffDetails$/,
      { total: 1, data: [{ timeOffEntryId: 'toe1', worker: { id: 'w1' }, date: '2026-01-05' }] },
    ],
    [/\/absenceManagement\/v4\/[^/]+\/workers\/w1\/timeOffDetails\/toe1$/, { timeOffEntryId: 'toe1' }],
    [/\/common\/v1\/[^/]+\/organizations$/, { total: 1, data: [{ id: 'org1', descriptor: 'Acme' }] }],
    [/\/common\/v1\/[^/]+\/organizations\/org1$/, { id: 'org1', descriptor: 'Acme' }],
    [/\/common\/v1\/[^/]+\/supervisoryOrganizations$/, { total: 1, data: [{ id: 'so1', descriptor: 'Sup Org' }] }],
    [/\/common\/v1\/[^/]+\/supervisoryOrganizations\/so1$/, { id: 'so1', descriptor: 'Sup Org' }],
    [
      /\/recruiting\/v4\/[^/]+\/jobPostings$/,
      {
        total: 1,
        data: [{ id: 'req1', title: 'Engineer', url: 'https://jobs.example.com/req1', startDate: '2026-01-01' }],
      },
    ],
    [/\/recruiting\/v1\/[^/]+\/jobPostings\/req1$/, { id: 'req1', title: 'Engineer' }],
    [/\/wql\/v1\/[^/]+\/data$/, { total: 1, data: [{ workdayID: 'w1' }] }],
  ];
  for (const [pattern, body] of routes) {
    if (pattern.test(path)) return { status: 200, body };
  }
  // Synthetic probes (e.g. custom object definitions) land here.
  return { status: 404, body: { error: 'not found' } };
}

describe.each(['workday-oauth', 'workday-cc'])('Workday smoke scenario with a %s connection', integrationId => {
  let server: Server;
  let baseUrl: string;
  let requests: Array<{ method: string | undefined; path: string; body: string }>;
  let errors: string[];
  let projects = 0;

  beforeAll(async () => {
    connection.integrationId = integrationId;
    integration.id = integrationId;
    integration.provider = integrationId;
    integration.authType = integrationId === 'workday-oauth' ? 'OAUTH2' : 'TWO_STEP';
    server = createServer((request, response) => {
      const target = request.url ?? '/';
      let body = '';
      request.on('data', chunk => (body += chunk));
      request.on('end', () => {
        const send = (status: number, payload: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(payload === undefined ? '' : JSON.stringify(payload));
        };
        if (target.endsWith('/connections')) return send(200, { connections: [connection] });
        if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
        if (target === `/v2/connections/${connection.id}/context`) {
          // Metadata-only on purpose: the scenario run doubles as the
          // representative end-to-end proof that every tool falls back to the
          // metadata tenant when the connection config has none (the tools
          // test covers config-only and precedence).
          return send(200, { connection_config: {}, metadata: { tenant: TENANT } });
        }
        if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected ${target}` });
        const path = new URL(target.slice(PROXY_PREFIX.length), 'http://workday.invalid').pathname;
        requests.push({ method: request.method, path, body });
        const { status, body: payload } = answer(request.method, path);
        send(status, payload);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    errors = [];
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_ALLOW_TIME_OFF', undefined);
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_TIME_OFF_WORKER_ID', undefined);
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_TIME_OFF_TYPE_ID', undefined);
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_CUSTOM_OBJECT_ID', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  async function runScenario() {
    const result = await runSmokeTests({
      providers: ['workday-oauth'],
      projectId: `proj_${++projects}`,
      accessToken: 'test-platform-token',
    });
    return result.outcomes[0]!;
  }

  const timeOffSubmits = () =>
    requests.filter(request => request.method === 'POST' && request.path.endsWith('/requestTimeOff'));

  it('covers every tool, chaining discovered ids, without any step failing', async () => {
    const outcome = await runScenario();

    expect(outcome.steps.filter(step => step.status === 'fail')).toEqual([]);
    // Every one of the 15 tools was invoked.
    const invoked = new Set(outcome.steps.map(step => step.toolId).filter(Boolean));
    expect(invoked.size).toBe(15);
    // Discovered ids are chained into the single-record reads.
    expect(requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: `/common/v1/${TENANT}/workers/w1` }),
    );
    expect(requests).toContainEqual(
      expect.objectContaining({
        method: 'GET',
        path: `/absenceManagement/v4/${TENANT}/workers/w1/timeOffDetails/toe1`,
      }),
    );
  });

  it('only ever submits time off with a synthetic worker id unless opted in', async () => {
    const outcome = await runScenario();

    expect(timeOffSubmits()).toHaveLength(1);
    expect(timeOffSubmits()[0]!.path).toContain('mastra-smoke');
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({ toolId: 'workday_oauth_submit_time_off_request', status: 'pass' }),
    );
  });

  it('submits real time off only with the opt-in gate, and reports the uncancellable leak', async () => {
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_ALLOW_TIME_OFF', '1');
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_TIME_OFF_WORKER_ID', 'w1');
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_TIME_OFF_TYPE_ID', 'tot1');

    const outcome = await runScenario();

    expect(timeOffSubmits().map(request => request.path)).toEqual([
      `/absenceManagement/v4/${TENANT}/workers/w1/requestTimeOff`,
    ]);
    expect(JSON.parse(timeOffSubmits()[0]!.body)).toMatchObject({
      days: [
        expect.objectContaining({ timeOffType: { id: 'tot1' }, comment: expect.stringContaining('mastra-smoke') }),
      ],
    });
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({ toolId: 'workday_oauth_submit_time_off_request', status: 'pass' }),
    );
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        name: 'cancel time off request',
        status: 'skip',
        detail: expect.stringContaining('bp1'),
      }),
    );
    // The leak report must name the business process Workday returned, so the
    // operator can find and cancel exactly that request in the sandbox.
    const leak = errors.find(error => error.includes('cancel it manually'));
    expect(leak).toContain('business process id bp1');
    expect(leak).toContain('Absence Request');
  });

  it('keeps the opt-in gate closed when only the flag is set without sandbox ids', async () => {
    vi.stubEnv('MASTRA_SMOKE_WORKDAY_ALLOW_TIME_OFF', '1');

    await runScenario();

    expect(timeOffSubmits()).toHaveLength(1);
    expect(timeOffSubmits()[0]!.path).toContain('mastra-smoke');
  });
});
