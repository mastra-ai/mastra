import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { MastraPlatform } from '@mastra/platform';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPlatformMcpRelay } from './platform-mcp.js';

// A stand-in for the Platform's hosted MCP route: it answers as an event stream with who asked.
const calls: string[] = [];
let server: ServerType;
let apiUrl: string;
beforeAll(async () => {
  const app = new Hono();
  app.post('/v1/mcp', async c => {
    const message = (await c.req.json()) as { id: number; method: string; params?: { name?: string } };
    calls.push(message.params?.name ?? message.method);
    if (c.req.header('authorization') !== 'Bearer session-token') return c.json({ error: 'Unauthorized' }, 401);
    return c.body(
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          method: message.method,
          organization: c.req.header('x-organization-id'),
          ...(message.method === 'tools/list'
            ? { tools: [{ name: 'list_logs' }, { name: 'add_credits' }, { name: 'aggregate_traces' }] }
            : {}),
        },
      })}\n\n`,
      200,
      { 'content-type': 'text/event-stream', 'mcp-session-id': 'session-1', 'set-cookie': 'leak=1' },
    );
  });
  server = await new Promise<ServerType>(resolve => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const toolsList = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

describe('Platform MCP relay', () => {
  it('sends Mastra Code’s MCP requests with the project’s credentials, on a private loopback address', async () => {
    const platform = new MastraPlatform({ accessToken: 'session-token', organizationId: 'org_1', apiUrl });
    const relay = await startPlatformMcpRelay(platform.getProject('proj_1'));
    try {
      const url = new URL(relay.url);
      expect(url.hostname).toBe('127.0.0.1');
      expect(url.pathname).toMatch(/^\/[0-9a-f-]{36}$/);

      // Whatever credential the client sends, the request goes out with the project's.
      const response = await toolsList(relay.url, { authorization: 'Bearer anything' });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('mcp-session-id')).toBe('session-1');
      expect(response.headers.get('set-cookie')).toBeNull();
      const data = (await response.text()).match(/^data: (.*)$/m)![1]!;
      expect(JSON.parse(data).result).toMatchObject({ method: 'tools/list', organization: 'org_1' });

      // Another path on the same port is refused, so only the address Mastra Code holds works.
      expect((await toolsList(`${url.origin}/v1/mcp`)).status).toBe(404);
    } finally {
      await relay.close();
    }
  });

  it('offers only the curated Platform tools, and refuses a call to any other without asking the Platform', async () => {
    const platform = new MastraPlatform({ accessToken: 'session-token', organizationId: 'org_1', apiUrl });
    const relay = await startPlatformMcpRelay(platform.getProject('proj_1'));
    const call = (name: string) =>
      fetch(relay.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: {} } }),
      });
    try {
      const data = (await (await toolsList(relay.url)).text()).match(/^data: (.*)$/m)![1]!;
      expect(JSON.parse(data).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        'list_logs',
        'aggregate_traces',
      ]);

      calls.length = 0;
      const refused = await (await call('add_credits')).json();
      expect(refused).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32602, message: 'Unknown tool: add_credits' },
      });
      expect(calls).toEqual([]);

      expect((await call('list_logs')).status).toBe(200);
      expect(calls).toEqual(['list_logs']);
    } finally {
      await relay.close();
    }
  });

  it('passes the Platform’s refusal through when the credential is refused', async () => {
    const platform = new MastraPlatform({ accessToken: 'expired', organizationId: 'org_1', apiUrl });
    const relay = await startPlatformMcpRelay(platform.getProject('proj_1'));
    try {
      expect((await toolsList(relay.url)).status).toBe(401);
    } finally {
      await relay.close();
    }
  });
});
