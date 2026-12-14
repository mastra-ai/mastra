import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MastraConnectError } from '../errors.js';
import { tools } from '../tools.js';

// The Salesforce tools run through the public `tools()` resolver against a
// real HTTP server standing in for the Mastra platform, so each test sees the
// exact request that would reach Salesforce through the proxy.

const connection = {
  id: 'sf_test',
  integrationId: 'salesforce',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'acme',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'salesforce',
  provider: 'salesforce',
  displayName: 'Salesforce',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

interface RecordedRequest {
  method: string | undefined;
  target: string;
  body?: unknown;
}

const ACCOUNT_ID = '001D000000K0fXOIAZ';

describe('Salesforce tools', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let answer: (target: string) => { status: number; body: unknown };
  let resolutions = 0;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const target = request.url ?? '/';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (target.endsWith('/connections')) return send(200, { connections: [connection] });
      if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
      if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected request ${target}` });
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: request.method,
        target: target.slice(PROXY_PREFIX.length),
        ...(raw && { body: JSON.parse(raw) }),
      });
      const { status, body } = answer(target.slice(PROXY_PREFIX.length));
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
    answer = () => ({ status: 204, body: undefined });
  });

  async function run(toolId: string, input: Record<string, unknown>) {
    const resolved = await tools({
      providers: { salesforce: { connectionId: connection.id } },
      allowTools: [toolId],
      projectId: `proj_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    const tool = resolved[toolId] as
      { execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown> } | undefined;
    if (!tool?.execute) throw new Error(`${toolId} was not resolved`);
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`${toolId} failed validation: ${result.message}`);
    return result;
  }

  async function expectRefused(toolId: string, input: Record<string, unknown>) {
    await expect(run(toolId, input)).rejects.toThrow(/failed validation/);
    expect(requests).toEqual([]);
  }

  describe('record lifecycle', () => {
    it('creates a record and reports the new id', async () => {
      answer = () => ({ status: 201, body: { id: ACCOUNT_ID, success: true, errors: [] } });

      const result = await run('salesforce_create_record', { sObject: 'Account', record: { Name: 'Acme' } });

      expect(requests).toEqual([
        { method: 'POST', target: '/services/data/v59.0/sobjects/Account/', body: { Name: 'Acme' } },
      ]);
      expect(result).toEqual({ id: ACCOUNT_ID, success: true, errors: [] });
    });

    it('reports a failed create instead of success', async () => {
      answer = () => ({
        status: 200,
        body: { id: '', success: false, errors: [{ message: 'Required fields are missing: [Name]' }] },
      });

      await expect(run('salesforce_create_record', { sObject: 'Account', record: {} })).rejects.toThrow(
        /Failed to create record/,
      );
    });

    it('reads back only the fields it asked for', async () => {
      answer = () => ({
        status: 200,
        body: {
          attributes: { type: 'Account', url: `/services/data/v62.0/sobjects/Account/${ACCOUNT_ID}` },
          Id: ACCOUNT_ID,
          Name: 'Acme',
        },
      });

      const result = await run('salesforce_get_record', {
        sObject: 'Account',
        recordId: ACCOUNT_ID,
        fields: ['Id', 'Name'],
      });

      expect(requests).toHaveLength(1);
      const target = new URL(`http://sf${requests[0]!.target}`);
      expect(target.pathname).toBe(`/services/data/v62.0/sobjects/Account/${ACCOUNT_ID}`);
      expect(target.searchParams.get('fields')).toBe('Id,Name');
      expect(result).toMatchObject({ Id: ACCOUNT_ID, Name: 'Acme' });
    });

    it('updates a record with only the fields it was given', async () => {
      const result = await run('salesforce_update_record', {
        sobject: 'Account',
        record_id: ACCOUNT_ID,
        fields: { Name: 'Acme (renamed)' },
      });

      expect(requests).toEqual([
        {
          method: 'PATCH',
          target: `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}`,
          body: { Name: 'Acme (renamed)' },
        },
      ]);
      expect(result).toEqual({ success: true });
    });

    it('deletes once and reports the id', async () => {
      const result = await run('salesforce_delete_record', { sobject: 'Account', recordId: ACCOUNT_ID });

      expect(requests).toEqual([{ method: 'DELETE', target: `/services/data/v63.0/sobjects/Account/${ACCOUNT_ID}` }]);
      expect(result).toEqual({ success: true, message: expect.stringContaining(ACCOUNT_ID) });
    });

    it('refuses an update with no fields without calling the proxy', async () => {
      await expectRefused('salesforce_update_record', { sobject: 'Account', record_id: ACCOUNT_ID });
    });

    it('encodes an sObject name so it cannot change the request path', async () => {
      answer = () => ({ status: 200, body: { id: ACCOUNT_ID, success: true, errors: [] } });

      await run('salesforce_create_record', { sObject: 'Account/../tooling', record: { Name: 'Acme' } });

      expect(requests[0]!.target).toBe('/services/data/v59.0/sobjects/Account%2F..%2Ftooling/');
    });
  });

  describe('query pagination', () => {
    it('follows nextRecordsUrl from a query to the next page', async () => {
      const locator = '/services/data/v63.0/query/01gD00000000abcIAQ-2000';
      answer = target =>
        target.includes('/query?')
          ? {
              status: 200,
              body: { totalSize: 4000, done: false, records: [{ Id: ACCOUNT_ID }], nextRecordsUrl: locator },
            }
          : { status: 200, body: { totalSize: 4000, done: true, records: [{ Id: '001D000000K0fXPIAZ' }] } };

      const page1 = (await run('salesforce_query_records', {
        soql: 'SELECT Id FROM Account ORDER BY Name',
      })) as { done: boolean; nextRecordsUrl?: string };

      expect(page1).toMatchObject({ done: false, totalSize: 4000, nextRecordsUrl: locator });
      const target = new URL(`http://sf${requests[0]!.target}`);
      expect(target.pathname).toBe('/services/data/v63.0/query');
      expect(target.searchParams.get('q')).toBe('SELECT Id FROM Account ORDER BY Name');

      const page2 = await run('salesforce_retrieve_query_more', { nextRecordsUrl: page1.nextRecordsUrl! });

      expect(requests[1]).toEqual({ method: 'GET', target: locator });
      expect(page2).toMatchObject({ done: true, records: [{ Id: '001D000000K0fXPIAZ' }] });
      expect(page2).not.toHaveProperty('nextRecordsUrl');
    });

    it('refuses a nextRecordsUrl that is not a query locator without calling the proxy', async () => {
      await expectRefused('salesforce_retrieve_query_more', { nextRecordsUrl: '/services/oauth2/userinfo' });
    });
  });

  describe('search', () => {
    it('runs a SOSL search and counts the matches', async () => {
      answer = () => ({
        status: 200,
        body: {
          searchRecords: [
            {
              attributes: { type: 'Account', url: `/services/data/v58.0/sobjects/Account/${ACCOUNT_ID}` },
              Id: ACCOUNT_ID,
            },
          ],
        },
      });

      const result = await run('salesforce_search_records', { q: 'FIND {Acme} IN NAME FIELDS' });

      const target = new URL(`http://sf${requests[0]!.target}`);
      expect(target.pathname).toBe('/services/data/v58.0/search');
      expect(target.searchParams.get('q')).toBe('FIND {Acme} IN NAME FIELDS');
      expect(result).toMatchObject({ totalSize: 1 });
    });
  });

  describe('vendor failures', () => {
    it('propagates a Salesforce error with its HTTP status', async () => {
      answer = () => ({
        status: 404,
        body: [{ message: 'The requested resource does not exist', errorCode: 'NOT_FOUND' }],
      });

      const failure = await run('salesforce_get_record', { sObject: 'Account', recordId: ACCOUNT_ID }).then(
        () => undefined,
        error => error as MastraConnectError,
      );

      expect(failure).toBeInstanceOf(MastraConnectError);
      expect(failure!.status).toBe(404);
      expect(failure!.response?.status).toBe(404);
    });

    it('rejects a vendor response that does not match the query schema', async () => {
      answer = () => ({ status: 200, body: { unexpected: 'shape' } });

      await expect(run('salesforce_query_records', { soql: 'SELECT Id FROM Account' })).rejects.toThrow();
    });
  });

  describe('retries', () => {
    it('does not replay a create after a transient 5xx', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(run('salesforce_create_record', { sObject: 'Account', record: { Name: 'Acme' } })).rejects.toThrow();

      expect(requests).toEqual([expect.objectContaining({ method: 'POST' })]);
    });

    it('does not replay an update PATCH even though the template asks for retries', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(
        run('salesforce_update_record', { sobject: 'Account', record_id: ACCOUNT_ID, fields: { Name: 'x' } }),
      ).rejects.toThrow();

      expect(requests).toEqual([expect.objectContaining({ method: 'PATCH' })]);
    });

    it('still retries reads after a transient 5xx', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(run('salesforce_query_records', { soql: 'SELECT Id FROM Account' })).rejects.toThrow();

      expect(requests).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({ method: 'GET' })));
    });
  });
});
