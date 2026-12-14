import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { tools } from '../tools.js';

// Regressions for two template bugs found in review, exercised through the
// public `tools()` resolver against a real HTTP server standing in for the
// Mastra platform (nothing below the vendor/platform wire is mocked):
//
// 1. Every Salesforce tool that takes a REST API version interpolates it into
//    the request path (several raw, without encodeURIComponent). Unconstrained,
//    `apiVersion: "v63.0/composite/sobjects?ids=a,b#"` turned delete_record's
//    single-record DELETE into a collection delete. The versions are now pinned
//    to the anchored `vNN.N` shape, so a poisoned version is refused before any
//    request leaves the tool.
// 2. sObject Collections answer HTTP 200 with per-record results, and a failed
//    record carries `"id": null` on the wire. The templates said
//    `id: z.string().optional()`, so one failed record made the whole mixed
//    response throw — losing the ids of the records that DID save, which the
//    smoke scenario needs for cleanup.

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
const CONTACT_ID = '003D000000QmQ5zIAF';

/** toolId → the input field that holds the Salesforce REST API version. */
const VERSION_FIELDS: Readonly<Record<string, string>> = {
  salesforce_composite_batch_request: 'apiVersion',
  salesforce_composite_graph_request: 'apiVersion',
  salesforce_composite_request: 'apiVersion',
  salesforce_create_record: 'version',
  salesforce_create_sobject_collection: 'apiVersion',
  salesforce_delete_record: 'apiVersion',
  salesforce_delete_sobject_collection: 'api_version',
  salesforce_describe_global: 'api_version',
  salesforce_describe_sobject: 'apiVersion',
  salesforce_get_quick_action_defaults: 'apiVersion',
  salesforce_get_record_by_external_id: 'version',
  salesforce_get_sobject_basic_info: 'apiVersion',
  salesforce_list_quick_actions: 'apiVersion',
  salesforce_query_all_records: 'apiVersion',
  salesforce_query_records: 'version',
  salesforce_search_records: 'apiVersion',
  salesforce_update_record: 'api_version',
  salesforce_upsert_record: 'api_version',
  salesforce_upsert_sobject_collection: 'version',
};

describe('Salesforce template hardening', () => {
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

  async function resolve(allowTools?: string[]) {
    return tools({
      providers: { salesforce: { connectionId: connection.id } },
      ...(allowTools && { allowTools }),
      projectId: `proj_hardening_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
  }

  async function run(toolId: string, input: Record<string, unknown>) {
    const resolved = await resolve([toolId]);
    const tool = resolved[toolId] as
      { execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown> } | undefined;
    if (!tool?.execute) throw new Error(`${toolId} was not resolved`);
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`${toolId} failed validation: ${result.message}`);
    return result;
  }

  async function expectVersionRefused(toolId: string, input: Record<string, unknown>) {
    await expect(run(toolId, input)).rejects.toThrow(/must be a Salesforce REST API version/);
    expect(requests).toEqual([]);
  }

  describe('API version pinning', () => {
    it('delete_record refuses an apiVersion that rewrites the path into a collection delete, without any request', async () => {
      await expectVersionRefused('salesforce_delete_record', {
        sobject: 'Account',
        recordId: ACCOUNT_ID,
        // Raw interpolation would yield DELETE
        // /services/data/v63.0/composite/sobjects?ids=...,...#/sobjects/Account/<id>
        // — a two-record collection delete instead of the requested single delete.
        apiVersion: `v63.0/composite/sobjects?ids=${ACCOUNT_ID},${CONTACT_ID}#`,
      });
    });

    it.each([
      ['63.0 (missing the v prefix)', '63.0'],
      ['v63 (no minor version)', 'v63'],
      ['v6.0 (not a supported two-digit version)', 'v6.0'],
      ['v63.0/ (trailing path separator)', 'v63.0/'],
      ['../v63.0 (path traversal)', '../v63.0'],
      ['v63.0?include=all (query injection)', 'v63.0?include=all'],
    ])('delete_record refuses a malformed version — %s — without any request', async (_name, apiVersion) => {
      await expectVersionRefused('salesforce_delete_record', { sobject: 'Account', recordId: ACCOUNT_ID, apiVersion });
    });

    it('delete_record still honors a well-formed version override', async () => {
      const result = await run('salesforce_delete_record', {
        sobject: 'Account',
        recordId: ACCOUNT_ID,
        apiVersion: 'v60.0',
      });

      expect(requests).toEqual([{ method: 'DELETE', target: `/services/data/v60.0/sobjects/Account/${ACCOUNT_ID}` }]);
      expect(result).toEqual({ success: true, message: expect.stringContaining(ACCOUNT_ID) });
    });

    it('upsert_sobject_collection refuses a poisoned required version without any request', async () => {
      await expectVersionRefused('salesforce_upsert_sobject_collection', {
        version: 'v63.0/composite/sobjects#',
        sobject: 'Contact',
        externalIdFieldName: 'External_Id__c',
        records: [{ External_Id__c: 'X-1', LastName: 'Smoke' }],
      });
    });

    it('upsert_sobject_collection still works with a well-formed required version', async () => {
      answer = () => ({ status: 200, body: [{ id: CONTACT_ID, success: true, created: true, errors: [] }] });

      const result = (await run('salesforce_upsert_sobject_collection', {
        version: 'v63.0',
        sobject: 'Contact',
        externalIdFieldName: 'External_Id__c',
        records: [{ External_Id__c: 'X-1', LastName: 'Smoke' }],
      })) as { results: Array<{ id?: string | null }> };

      expect(requests).toEqual([
        {
          method: 'PATCH',
          target: '/services/data/v63.0/composite/sobjects/Contact/External_Id__c',
          body: { records: [{ External_Id__c: 'X-1', LastName: 'Smoke' }] },
        },
      ]);
      expect(result.results[0]!.id).toBe(CONTACT_ID);
    });

    it('every version-taking tool pins the version pattern in the JSON schema the model sees', async () => {
      const resolved = await resolve();

      for (const [toolId, field] of Object.entries(VERSION_FIELDS)) {
        const tool = resolved[toolId] as { inputSchema?: z.ZodType } | undefined;
        expect(tool?.inputSchema, `${toolId} was not resolved with an input schema`).toBeDefined();
        const jsonSchema = z.toJSONSchema(tool!.inputSchema!) as {
          required?: string[];
          properties?: Record<string, unknown>;
        };
        expect(jsonSchema.properties?.[field], `${toolId}.${field} must pin the version syntax`).toMatchObject({
          type: 'string',
          pattern: '^v\\d{2,3}\\.\\d$',
        });
      }
      // upsert_sobject_collection's version is required by the template and must stay required.
      const upsert = resolved['salesforce_upsert_sobject_collection'] as unknown as { inputSchema: z.ZodType };
      expect((z.toJSONSchema(upsert.inputSchema) as { required?: string[] }).required).toContain('version');
    });
  });

  describe('collection save results with null ids', () => {
    const failure = {
      id: null,
      success: false,
      errors: [
        {
          statusCode: 'REQUIRED_FIELD_MISSING',
          message: 'Required fields are missing: [LastName]',
          fields: ['LastName'],
        },
      ],
    };

    it('create_sobject_collection returns a mixed response and keeps the successful id', async () => {
      answer = () => ({ status: 200, body: [{ id: CONTACT_ID, success: true, errors: [] }, failure] });

      const result = (await run('salesforce_create_sobject_collection', {
        records: [{ attributes: { type: 'Contact' }, LastName: 'Kept' }, { attributes: { type: 'Contact' } }],
      })) as { results: Array<{ id?: string | null; success: boolean }> };

      expect(result.results).toEqual([
        { id: CONTACT_ID, success: true, errors: [] },
        { id: null, success: false, errors: failure.errors },
      ]);
    });

    it('update_sobject_collection returns a mixed response and keeps the successful id', async () => {
      answer = () => ({ status: 200, body: [{ id: CONTACT_ID, success: true, errors: [] }, failure] });

      const result = (await run('salesforce_update_sobject_collection', {
        records: [
          { attributes: { type: 'Contact' }, id: CONTACT_ID, LastName: 'Kept' },
          { attributes: { type: 'Contact' }, id: ACCOUNT_ID, LastName: '' },
        ],
      })) as { results: Array<{ id?: string | null; success: boolean }> };

      expect(result.results).toEqual([
        { id: CONTACT_ID, success: true, errors: [] },
        { id: null, success: false, errors: failure.errors },
      ]);
    });

    it('upsert_sobject_collection returns a mixed response and keeps the successful id', async () => {
      answer = () => ({
        status: 200,
        body: [
          { id: CONTACT_ID, success: true, created: true, errors: [] },
          { ...failure, created: false },
        ],
      });

      const result = (await run('salesforce_upsert_sobject_collection', {
        version: 'v63.0',
        sobject: 'Contact',
        externalIdFieldName: 'External_Id__c',
        records: [{ External_Id__c: 'X-1', LastName: 'Kept' }, { External_Id__c: 'X-2' }],
      })) as { results: Array<{ id?: string | null; success: boolean }> };

      expect(result.results).toEqual([
        { id: CONTACT_ID, success: true, created: true, errors: [] },
        { id: null, success: false, created: false, errors: failure.errors },
      ]);
    });

    it('delete_sobject_collection keeps the real error of a failed delete alongside successful ids', async () => {
      answer = () => ({
        status: 200,
        body: [
          { id: CONTACT_ID, success: true, errors: [] },
          { id: null, success: false, errors: [{ statusCode: 'DELETE_FAILED', message: 'entity is deleted' }] },
        ],
      });

      const result = (await run('salesforce_delete_sobject_collection', {
        api_version: 'v63.0',
        sObjectName: 'Contact',
        ids: [CONTACT_ID, ACCOUNT_ID],
      })) as { results: Array<{ id?: string | null; success: boolean; errors?: unknown[] }> };

      expect(result.results).toEqual([
        { id: CONTACT_ID, success: true },
        // The real vendor error must survive — not the template's synthetic
        // "Invalid result item" fallback that a null id used to trigger.
        { id: null, success: false, errors: [{ statusCode: 'DELETE_FAILED', message: 'entity is deleted' }] },
      ]);
    });
  });
});
