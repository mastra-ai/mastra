import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MastraConnectError } from '../errors.js';
import type { askEntityTool } from '../providers/gong/tools/ask-entity.js';
import type { deleteCrmIntegrationTool } from '../providers/gong/tools/delete-crm-integration.js';
import type { getCallTool } from '../providers/gong/tools/get-call.js';
import type { listCallsTool } from '../providers/gong/tools/list-calls.js';
import { ToolActionError } from '../runtime/platform-proxy.js';
import { tools } from '../tools.js';

// Regression coverage for the fabricated `gong_get_call` 404 fallback: the
// upstream Nango template returned a hardcoded "Example call" object (fake id,
// fake participant emails) whenever Gong answered 404, so an agent asking for
// a missing call received convincing fabricated data instead of an error. The
// generator adaptation (`adaptGongGetCall`) replaces both fabricated returns
// with a typed `not_found` ActionError; these tests pin that at the wire.
//
// The tools run through the public `tools()` resolver against a real HTTP
// server standing in for the Mastra platform; only the Gong responses relayed
// by the proxy endpoint are scripted.

interface RecordedRequest {
  method: string | undefined;
  path: string;
  search: URLSearchParams;
  body: unknown;
}

const connection = {
  id: 'gong_test',
  integrationId: 'gong',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'test',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'gong',
  provider: 'gong',
  displayName: 'Gong',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

/** A `GET /v2/calls/{id}` response in the shape the live Gong API returns it. */
const liveCallResponse = {
  requestId: 'req_1',
  call: {
    id: '7782342274025937895',
    url: 'https://app.gong.io/call?id=7782342274025937895',
    title: 'Renewal sync',
    scheduled: '2026-02-17T02:30:00-08:00',
    started: '2026-02-17T02:30:00-08:00',
    duration: 460,
    primaryUserId: '234599484848423',
    direction: 'Inbound',
    system: 'Outreach',
    scope: 'Internal',
    media: 'Video',
    language: 'eng',
    workspaceId: '623457276584334',
    sdrDisposition: 'Got the gatekeeper',
    clientUniqueId: '7JEHFRGXDDZFEW2FC4U',
    customData: 'Conference Call',
    purpose: 'Demo Call',
    meetingUrl: 'https://zoom.us/j/123',
    isPrivate: false,
    calendarEventId: 'abcde@google.com',
  },
};

/** Gong's 404 body for a call id that does not exist. */
const gongCallNotFoundBody = {
  requestId: 'req_404',
  errors: ['No call found for the provided id'],
};

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

describe('gong tools over the platform proxy wire', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[];
  /** Scripted vendor responses keyed by proxied path, consumed in order per path. */
  let vendorResponses: Map<string, Array<{ status: number; body: unknown }>>;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const path = url.pathname;
      requests.push({ method: request.method, path, search: url.searchParams, body: await readJson(request) });
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const proxyPrefix = `/v2/connections/${connection.id}/proxy/`;
      if (path.startsWith(proxyPrefix)) {
        const vendorPath = `/${path.slice(proxyPrefix.length)}`;
        const queue = vendorResponses.get(vendorPath);
        const scripted = queue?.shift();
        if (scripted) return send(scripted.status, scripted.body);
        return send(500, { error: `no scripted Gong response for ${vendorPath}` });
      }
      // Platform (non-proxied) endpoints — matched after the proxy branch so
      // proxied vendor paths like /v2/crm/integrations never land here.
      if (path.endsWith('/connections')) return send(200, { connections: [connection] });
      if (path.endsWith('/integrations')) return send(200, { integrations: [integration] });
      return send(404, { error: `unexpected request ${request.method} ${path}` });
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
    vendorResponses = new Map();
  });

  function scriptVendor(path: string, status: number, body: unknown) {
    const queue = vendorResponses.get(path) ?? [];
    queue.push({ status, body });
    vendorResponses.set(path, queue);
  }

  async function resolveTool<T>(toolId: string): Promise<T> {
    const resolve = tools({
      providers: ['gong'],
      allowTools: [toolId],
      projectId: 'proj_test',
      client: { accessToken: 'test-platform-token', baseUrl },
    });
    const tool = (await resolve())[toolId] as T | undefined;
    if (!tool) throw new Error(`${toolId} was not resolved`);
    return tool;
  }

  async function executeOk<TOutput>(tool: { execute?: Function }, input: unknown): Promise<TOutput> {
    if (!tool.execute) throw new Error('tool has no execute');
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`output failed validation: ${result.message}`);
    return result as TOutput;
  }

  describe('gong_get_call', () => {
    it('returns the live-shaped call from a 200 response', async () => {
      scriptVendor('/v2/calls/7782342274025937895', 200, liveCallResponse);
      const tool = await resolveTool<ReturnType<typeof getCallTool>>('gong_get_call');

      const result = await executeOk<Record<string, unknown>>(tool, { id: '7782342274025937895' });

      expect(result).toMatchObject({
        id: '7782342274025937895',
        title: 'Renewal sync',
        duration: 460,
        primaryUserId: '234599484848423',
        workspaceId: '623457276584334',
        isPrivate: false,
      });
      const proxied = requests.find(request => request.path.includes('/proxy/'));
      expect(proxied).toMatchObject({
        method: 'GET',
        path: `/v2/connections/${connection.id}/proxy/v2/calls/7782342274025937895`,
      });
    });

    it('surfaces a vendor 404 as a typed not_found error, never fabricated call data', async () => {
      scriptVendor('/v2/calls/999999999', 404, gongCallNotFoundBody);
      const tool = await resolveTool<ReturnType<typeof getCallTool>>('gong_get_call');

      // Before the generator adaptation this resolved successfully with a
      // hardcoded "Example call" object. It must reject instead.
      const execution = tool.execute!({ id: '999999999' }, { requestContext: new RequestContext() });
      await expect(execution).rejects.toBeInstanceOf(ToolActionError);
      await expect(execution).rejects.toMatchObject({
        payload: { type: 'not_found', callId: '999999999' },
      });
    });

    it('does not resolve with any data when the call does not exist', async () => {
      scriptVendor('/v2/calls/424242', 404, gongCallNotFoundBody);
      const tool = await resolveTool<ReturnType<typeof getCallTool>>('gong_get_call');

      let resolved: unknown;
      let rejected: unknown;
      try {
        resolved = await tool.execute!({ id: '424242' }, { requestContext: new RequestContext() });
      } catch (error) {
        rejected = error;
      }
      // The fabricated fallback resolved with { id: '7782342274025937895', title: 'Example call', ... }.
      expect(resolved).toBeUndefined();
      expect(rejected).toBeInstanceOf(ToolActionError);
      expect(JSON.stringify((rejected as ToolActionError).payload)).not.toContain('Example call');
    });
  });

  describe('gong_list_calls', () => {
    it('lists calls and forwards the pagination cursor on the next page', async () => {
      scriptVendor('/v2/calls', 200, {
        requestId: 'req_page1',
        records: { totalRecords: 2, currentPageSize: 1, cursor: 'cursor-page-2' },
        calls: [{ id: '111', title: 'First call', duration: 100, workspaceId: '623457276584334' }],
      });
      scriptVendor('/v2/calls', 200, {
        requestId: 'req_page2',
        records: { totalRecords: 2, currentPageSize: 1 },
        calls: [{ id: '222', title: 'Second call', duration: 200 }],
      });
      const tool = await resolveTool<ReturnType<typeof listCallsTool>>('gong_list_calls');

      const page1 = await executeOk<{ calls: Array<{ id: string }>; nextCursor?: string | null }>(tool, {
        fromDateTime: '2026-01-01T00:00:00Z',
        toDateTime: '2026-01-31T23:59:59Z',
      });
      expect(page1.calls).toEqual([{ id: '111', title: 'First call', duration: 100, workspaceId: '623457276584334' }]);
      expect(page1.nextCursor).toBe('cursor-page-2');

      const page2 = await executeOk<{ calls: Array<{ id: string }>; nextCursor?: string | null }>(tool, {
        fromDateTime: '2026-01-01T00:00:00Z',
        toDateTime: '2026-01-31T23:59:59Z',
        cursor: page1.nextCursor!,
      });
      expect(page2.calls).toEqual([{ id: '222', title: 'Second call', duration: 200 }]);
      expect(page2.nextCursor).toBeUndefined();

      const proxied = requests.filter(request => request.path.includes('/proxy/v2/calls'));
      expect(proxied).toHaveLength(2);
      expect(proxied[0]!.search.get('fromDateTime')).toBe('2026-01-01T00:00:00Z');
      expect(proxied[0]!.search.get('cursor')).toBeNull();
      expect(proxied[1]!.search.get('cursor')).toBe('cursor-page-2');
    });

    it('surfaces a vendor 404 as a MastraConnectError (observed semantics)', async () => {
      // The generated template tries to turn Gong's 404 "No calls found..."
      // into an empty list, but it requires `error.response.data`, which
      // MastraConnectError does not carry — so through this SDK an empty
      // date range currently surfaces as a provider error, not a silent
      // empty success. This test documents that observed behavior honestly;
      // if the fallback is ever wired up, update this test deliberately.
      scriptVendor('/v2/calls', 404, {
        requestId: 'req_empty',
        errors: ['No calls found corresponding to the provided filters'],
      });
      const tool = await resolveTool<ReturnType<typeof listCallsTool>>('gong_list_calls');

      const execution = tool.execute!(
        { fromDateTime: '2030-01-01T00:00:00Z', toDateTime: '2030-01-02T00:00:00Z' },
        { requestContext: new RequestContext() },
      );
      await expect(execution).rejects.toBeInstanceOf(MastraConnectError);
      await expect(execution).rejects.toMatchObject({ status: 404, source: 'provider' });
    });
  });

  describe('gong_delete_crm_integration', () => {
    // Regression for the fabricated cleanup success: the upstream template
    // caught thrown 401/404/409 errors and "translated" them into the success
    // output via `error.response.data`, which MastraConnectError never
    // carries — so the translation parsed `{}` (every provider field is
    // optional) and a denied or conflicted delete RESOLVED with an empty
    // object. Smoke cleanup then reported success while the record leaked.
    // The generator adaptation (adaptGongDeleteCrmIntegration) rethrows those
    // as typed ActionErrors; these tests pin that at the wire.
    const input = { integrationId: '7654321', clientRequestId: 'mastra-test-delete' };

    it('deletes on a 200 and forwards id + clientRequestId as query params', async () => {
      scriptVendor('/v2/crm/integrations', 200, { requestId: 'req_del', clientRequestId: 'mastra-test-delete' });
      const tool = await resolveTool<ReturnType<typeof deleteCrmIntegrationTool>>('gong_delete_crm_integration');

      const result = await executeOk<Record<string, unknown>>(tool, input);

      expect(result).toMatchObject({ requestId: 'req_del', clientRequestId: 'mastra-test-delete' });
      const proxied = requests.find(request => request.path.includes('/proxy/'));
      expect(proxied).toMatchObject({
        method: 'DELETE',
        path: `/v2/connections/${connection.id}/proxy/v2/crm/integrations`,
      });
      expect(proxied!.search.get('integrationId')).toBe('7654321');
      expect(proxied!.search.get('clientRequestId')).toBe('mastra-test-delete');
    });

    it.each([
      [401, 'unauthorized', ['Missing required scope api:crm:integration:delete']],
      [404, 'not_found', ['Integration not found']],
      [409, 'conflict', ['Integration is busy']],
    ])('surfaces a vendor %d as a typed %s error instead of resolving with {}', async (status, type, errors) => {
      scriptVendor('/v2/crm/integrations', status, { requestId: `req_${status}`, errors });
      const tool = await resolveTool<ReturnType<typeof deleteCrmIntegrationTool>>('gong_delete_crm_integration');

      let resolved: unknown;
      let rejected: unknown;
      try {
        resolved = await tool.execute!(input, { requestContext: new RequestContext() });
      } catch (error) {
        rejected = error;
      }
      // Before the adaptation this resolved with `{}`, making a failed delete
      // indistinguishable from a completed one.
      expect(resolved).toBeUndefined();
      expect(rejected).toBeInstanceOf(ToolActionError);
      expect((rejected as ToolActionError).payload).toMatchObject({ type, status });
      expect((rejected as ToolActionError).message).toContain('did not delete CRM integration 7654321');
    });
  });

  describe('gong_ask_entity', () => {
    it('returns the AI answer from a 200 response', async () => {
      scriptVendor('/v2/entities/ask-entity', 200, { requestId: 'req_ask', answer: 'The deal is in stage 2.' });
      const tool = await resolveTool<ReturnType<typeof askEntityTool>>('gong_ask_entity');

      const result = await executeOk<{ answer: string | null }>(tool, {
        entityType: 'Account',
        entityId: '123',
        question: 'What is the deal status?',
      });

      expect(result).toEqual({ answer: 'The deal is in stage 2.' });
      const proxied = requests.find(request => request.path.includes('/proxy/'));
      expect(proxied).toMatchObject({
        method: 'POST',
        path: `/v2/connections/${connection.id}/proxy/v2/entities/ask-entity`,
        body: { entityType: 'Account', entityId: '123', question: 'What is the deal status?' },
      });
    });

    it('surfaces a vendor 405 as a typed feature_not_available error, never a canned answer', async () => {
      // The upstream template resolved a 405 (beta/plan-gated account) with
      // the literal string "This feature is not available on this Gong
      // account." — indistinguishable from a real AI answer. The generator
      // adaptation (adaptGongAskEntity) replaces it with a typed error.
      scriptVendor('/v2/entities/ask-entity', 405, { requestId: 'req_405', errors: ['Method Not Allowed'] });
      const tool = await resolveTool<ReturnType<typeof askEntityTool>>('gong_ask_entity');

      let resolved: unknown;
      let rejected: unknown;
      try {
        resolved = await tool.execute!(
          { entityType: 'Account', entityId: '123', question: 'What is the deal status?' },
          { requestContext: new RequestContext() },
        );
      } catch (error) {
        rejected = error;
      }
      expect(resolved).toBeUndefined();
      expect(rejected).toBeInstanceOf(ToolActionError);
      expect((rejected as ToolActionError).payload).toMatchObject({ type: 'feature_not_available', status: 405 });
      expect((rejected as ToolActionError).message).toContain('not available on this account');
    });
  });
});
