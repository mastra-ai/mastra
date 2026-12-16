import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { tools } from '../tools.js';

// The Workday tools run through the public `tools()` resolver against a real
// HTTP server standing in for the Mastra platform, so each test sees the exact
// request that would reach Workday through the proxy. The tenant deliberately
// contains a space so the tests prove every endpoint URI-encodes it.

const TENANT = 'acme hr';
const TENANT_ENCODED = encodeURIComponent(TENANT);

interface ResolvedTool {
  execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown>;
}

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

interface RecordedRequest {
  method: string | undefined;
  path: string;
  params: Record<string, string>;
  body?: Record<string, unknown>;
}

describe.each(['workday-oauth', 'workday-cc'])('Workday tools with a %s connection', integrationId => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let answer: (request: RecordedRequest) => { status: number; body: unknown };
  let context: { connection_config: Record<string, unknown>; metadata: Record<string, unknown> | null };

  beforeAll(async () => {
    connection.integrationId = integrationId;
    integration.id = integrationId;
    integration.provider = integrationId;
    integration.authType = integrationId === 'workday-oauth' ? 'OAUTH2' : 'TWO_STEP';
    server = createServer(async (request, response) => {
      const target = request.url ?? '/';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (target.endsWith('/connections')) return send(200, { connections: [connection] });
      if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
      if (target === `/v2/connections/${connection.id}/context`) return send(200, context);
      if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected request ${target}` });
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = new URL(target.slice(PROXY_PREFIX.length), 'http://workday.invalid');
      const recorded: RecordedRequest = {
        method: request.method,
        path: url.pathname,
        params: Object.fromEntries(url.searchParams),
        ...(raw && { body: JSON.parse(raw) }),
      };
      requests.push(recorded);
      const { status, body } = answer(recorded);
      send(status, body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    answer = () => ({ status: 200, body: {} });
    // The default connection carries the tenant only in the connection config
    // (the preferred source); the explicit tenant-resolution tests below cover
    // the metadata fallback, precedence, and the missing-tenant failure.
    context = { connection_config: { tenant: TENANT }, metadata: null };
  });

  let resolutions = 0;
  async function run(toolId: string, input: Record<string, unknown>) {
    const resolved = await tools({
      providers: { 'workday-oauth': { connectionId: connection.id } },
      allowTools: [toolId],
      projectId: `proj_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    const tool = resolved[toolId] as ResolvedTool | undefined;
    if (!tool?.execute) throw new Error(`${toolId} was not resolved`);
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`${toolId} failed validation: ${result.message}`);
    return result;
  }

  it('resolves all 15 generated tools', async () => {
    const resolved = await tools({
      providers: { 'workday-oauth': { connectionId: connection.id } },
      projectId: `proj_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    expect(Object.keys(resolved).sort()).toEqual([
      'workday_oauth_execute_wql_query',
      'workday_oauth_get_custom_object_definition',
      'workday_oauth_get_job_requisition',
      'workday_oauth_get_organization',
      'workday_oauth_get_supervisory_organization',
      'workday_oauth_get_time_off_detail',
      'workday_oauth_get_worker',
      'workday_oauth_get_worker_compensation',
      'workday_oauth_list_job_requisitions',
      'workday_oauth_list_organizations',
      'workday_oauth_list_supervisory_organizations',
      'workday_oauth_list_worker_absence_balances',
      'workday_oauth_list_worker_time_off',
      'workday_oauth_list_workers',
      'workday_oauth_submit_time_off_request',
    ]);
  });

  describe('list_workers', () => {
    it('encodes the tenant, maps workers, and pages with a numeric cursor', async () => {
      answer = () => ({
        status: 200,
        body: {
          total: 5,
          data: [
            {
              id: 'w1',
              descriptor: 'Ada Lovelace',
              businessTitle: 'Engineer',
              // Vendor fields the output schema does not declare must be dropped.
              compensationGrade: 'secret',
            },
            { id: 'w2' },
          ],
        },
      });

      const result = await run('workday_oauth_list_workers', { limit: 2 });

      expect(requests).toEqual([
        expect.objectContaining({
          method: 'GET',
          path: `/common/v1/${TENANT_ENCODED}/workers`,
          params: { limit: '2', offset: '0' },
        }),
      ]);
      expect(result).toEqual({
        items: [{ id: 'w1', descriptor: 'Ada Lovelace', businessTitle: 'Engineer' }, { id: 'w2' }],
        total: 5,
        nextCursor: '2',
      });
    });

    it('resumes from the cursor and stops paging on the last page', async () => {
      answer = () => ({ status: 200, body: { total: 5, data: [{ id: 'w5' }] } });

      const result = await run('workday_oauth_list_workers', { cursor: '4', limit: 2, search: 'ada' });

      expect(requests[0]!.params).toEqual({ limit: '2', offset: '4', search: 'ada' });
      expect(result).toEqual({ items: [{ id: 'w5' }], total: 5 });
    });

    it('rejects a non-numeric cursor before calling Workday', async () => {
      await expect(run('workday_oauth_list_workers', { cursor: 'not-a-number' })).rejects.toThrow(/cursor/i);
      expect(requests).toEqual([]);
    });

    it('propagates a worker that fails the provider schema', async () => {
      answer = () => ({ status: 200, body: { total: 1, data: [{ descriptor: 'missing id' }] } });

      await expect(run('workday_oauth_list_workers', {})).rejects.toThrow();
    });
  });

  describe('tenant resolution', () => {
    // Representative consumers from each pre-rewrite template style: the
    // upstream templates disagreed (list_workers read only metadata,
    // execute_wql_query only the connection config, get_organization either),
    // so these lock the canonical config-first/metadata-fallback behavior in
    // across all of them through the public tools() surface.
    const emptyPage = { total: 0, data: [] };

    it('resolves the tenant from metadata when the connection config has none', async () => {
      context = { connection_config: {}, metadata: { tenant: TENANT } };
      answer = () => ({ status: 200, body: emptyPage });

      await run('workday_oauth_list_workers', {});
      await run('workday_oauth_execute_wql_query', { query: 'SELECT workdayID FROM allWorkers' });

      expect(requests.map(request => request.path)).toEqual([
        `/common/v1/${TENANT_ENCODED}/workers`,
        `/wql/v1/${TENANT_ENCODED}/data`,
      ]);
    });

    it('prefers the connection config tenant over a conflicting metadata tenant', async () => {
      context = { connection_config: { tenant: 'config tenant' }, metadata: { tenant: 'metadata-tenant' } };
      answer = () => ({ status: 200, body: emptyPage });

      await run('workday_oauth_list_workers', {});
      await run('workday_oauth_execute_wql_query', { query: 'SELECT workdayID FROM allWorkers' });

      expect(requests.map(request => request.path)).toEqual([
        '/common/v1/config%20tenant/workers',
        '/wql/v1/config%20tenant/data',
      ]);
    });

    it('treats an empty config tenant as unset and falls back to metadata', async () => {
      context = { connection_config: { tenant: '' }, metadata: { tenant: TENANT } };
      answer = () => ({ status: 200, body: emptyPage });

      await run('workday_oauth_list_workers', {});

      expect(requests[0]!.path).toBe(`/common/v1/${TENANT_ENCODED}/workers`);
    });

    const missingTenantCases: Array<[string, Record<string, unknown>]> = [
      ['workday_oauth_list_workers', {}],
      ['workday_oauth_execute_wql_query', { query: 'SELECT workdayID FROM allWorkers' }],
      ['workday_oauth_get_organization', { id: 'org1' }],
      [
        'workday_oauth_submit_time_off_request',
        {
          worker_id: 'w1',
          time_off_type_id: 'tot1',
          start_date: '2027-03-01',
          end_date: '2027-03-01',
          daily_quantity: 1,
        },
      ],
    ];

    it.each(missingTenantCases)(
      '%s fails without calling Workday when neither source has a tenant',
      async (toolId, input) => {
        context = { connection_config: {}, metadata: {} };

        await expect(run(toolId, input)).rejects.toThrow(/tenant/i);
        expect(requests).toEqual([]);
      },
    );

    it('fails without calling Workday when the connection has no metadata at all', async () => {
      context = { connection_config: {}, metadata: null };

      await expect(run('workday_oauth_list_workers', {})).rejects.toThrow(/tenant/i);
      expect(requests).toEqual([]);
    });

    it('ignores a model-supplied tenant input and uses the connection tenant', async () => {
      // The upstream get-supervisory-organization template accepted a
      // model-controlled `tenant` input that could redirect the call to
      // another tenant; the generator removes it, so the value is stripped by
      // input validation and the connection decides the tenant.
      answer = () => ({ status: 200, body: { id: 'so1' } });

      await run('workday_oauth_get_supervisory_organization', { id: 'so1', tenant: 'attacker-tenant' });

      expect(requests[0]!.path).toBe(`/common/v1/${TENANT_ENCODED}/supervisoryOrganizations/so1`);
    });
  });

  describe('single-record reads', () => {
    it('gets a worker by id discovered from the list (chained workflow)', async () => {
      answer = request => {
        if (request.path.endsWith('/workers')) {
          return { status: 200, body: { total: 1, data: [{ id: 'w1', descriptor: 'Ada' }] } };
        }
        return { status: 200, body: { id: 'w1', descriptor: 'Ada', isManager: true, unknownVendorField: 'x' } };
      };

      const list = (await run('workday_oauth_list_workers', { limit: 1 })) as { items: Array<{ id: string }> };
      const worker = await run('workday_oauth_get_worker', { worker_id: list.items[0]!.id });

      expect(requests[1]).toMatchObject({
        method: 'GET',
        path: `/common/v1/${TENANT_ENCODED}/workers/w1`,
      });
      expect(worker).toEqual({ id: 'w1', descriptor: 'Ada', isManager: true });
    });

    it('URI-encodes a worker id in the path', async () => {
      answer = () => ({ status: 200, body: { id: 'a/b' } });

      await run('workday_oauth_get_worker', { worker_id: 'a/b' });

      expect(requests[0]!.path).toBe(`/common/v1/${TENANT_ENCODED}/workers/a%2Fb`);
    });

    it('propagates a vendor 404 as an error', async () => {
      answer = () => ({ status: 404, body: { error: 'not found' } });

      await expect(run('workday_oauth_get_worker', { worker_id: 'missing' })).rejects.toThrow();
    });
  });

  describe('execute_wql_query', () => {
    it('sends a short query as GET with query params', async () => {
      answer = () => ({ status: 200, body: { total: 1, data: [{ workdayID: 'w1' }] } });

      const result = await run('workday_oauth_execute_wql_query', {
        query: 'SELECT workdayID FROM allWorkers',
        limit: 10,
      });

      expect(requests).toEqual([
        expect.objectContaining({
          method: 'GET',
          path: `/wql/v1/${TENANT_ENCODED}/data`,
          params: { query: 'SELECT workdayID FROM allWorkers', limit: '10' },
        }),
      ]);
      expect(result).toEqual({ total: 1, rows: [{ workdayID: 'w1' }] });
    });

    it('sends a long query as POST with a JSON body', async () => {
      answer = () => ({ status: 200, body: { total: 0, data: [] } });
      const query = `SELECT workdayID FROM allWorkers WHERE fullName IN (${'x'.repeat(2050)})`;

      await run('workday_oauth_execute_wql_query', { query });

      expect(requests).toEqual([
        expect.objectContaining({
          method: 'POST',
          path: `/wql/v1/${TENANT_ENCODED}/data`,
          body: { query },
        }),
      ]);
    });
  });

  describe('submit_time_off_request', () => {
    const input = {
      worker_id: 'w1',
      time_off_type_id: 'tot1',
      start_date: '2027-03-01',
      end_date: '2027-03-03',
      daily_quantity: 1,
      daily_quantities: [{ date: '2027-03-02', quantity: 0.5 }],
      comment: 'smoke',
    };
    const submitted = {
      businessProcessParameters: {
        overallBusinessProcess: { id: 'bp1', descriptor: 'Absence Request: Ada' },
        overallStatus: 'In Progress',
      },
      days: [{ id: 'd1', date: '2027-03-01', dailyQuantity: 1 }],
    };

    it('expands the date range into day entries and posts once', async () => {
      answer = () => ({ status: 200, body: submitted });

      const result = await run('workday_oauth_submit_time_off_request', input);

      expect(requests).toEqual([
        expect.objectContaining({
          method: 'POST',
          path: `/absenceManagement/v4/${TENANT_ENCODED}/workers/w1/requestTimeOff`,
          body: {
            days: [
              { date: '2027-03-01', dailyQuantity: 1, timeOffType: { id: 'tot1' }, comment: 'smoke' },
              { date: '2027-03-02', dailyQuantity: 0.5, timeOffType: { id: 'tot1' }, comment: 'smoke' },
              { date: '2027-03-03', dailyQuantity: 1, timeOffType: { id: 'tot1' }, comment: 'smoke' },
            ],
          },
        }),
      ]);
      expect(result).toEqual({
        id: 'bp1',
        descriptor: 'Absence Request: Ada',
        status: 'In Progress',
        days: [{ id: 'd1', date: '2027-03-01', daily_quantity: '1' }],
      });
    });

    it('rejects a start date after the end date before calling Workday', async () => {
      await expect(
        run('workday_oauth_submit_time_off_request', { ...input, start_date: '2027-03-09', end_date: '2027-03-01' }),
      ).rejects.toThrow(/start_date/);
      expect(requests).toEqual([]);
    });

    it('does not replay the write after a transient 5xx', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(run('workday_oauth_submit_time_off_request', input)).rejects.toThrow();

      expect(requests).toHaveLength(1);
    });

    it('fails when Workday omits the business process id', async () => {
      answer = () => ({ status: 200, body: { days: [] } });

      await expect(run('workday_oauth_submit_time_off_request', input)).rejects.toThrow(/business process/i);
    });
  });

  describe('retries', () => {
    it('retries a read after a transient 5xx', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(run('workday_oauth_get_worker', { worker_id: 'w1' })).rejects.toThrow();

      expect(requests.length).toBeGreaterThan(1);
      for (const request of requests) {
        expect(request).toMatchObject({ method: 'GET', path: `/common/v1/${TENANT_ENCODED}/workers/w1` });
      }
    });
  });

  describe('list_organizations', () => {
    it('passes offset pagination through and returns raw organization records', async () => {
      answer = () => ({
        status: 200,
        body: { total: 3, data: [{ id: 'org1', descriptor: 'Acme' }] },
      });

      const result = await run('workday_oauth_list_organizations', { limit: 1, offset: 2 });

      expect(requests[0]).toMatchObject({
        method: 'GET',
        path: `/common/v1/${TENANT_ENCODED}/organizations`,
        params: { limit: '1', offset: '2' },
      });
      expect(result).toMatchObject({ organizations: [{ id: 'org1', descriptor: 'Acme' }] });
    });
  });
});
