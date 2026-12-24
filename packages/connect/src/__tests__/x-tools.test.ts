import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { tools } from '../tools.js';
import type { ToolsOptions } from '../tools.js';

const user = { id: '12345', name: 'Test account', username: 'test_account' };

describe('X provider connections', () => {
  let server: Server;
  let baseUrl: string;
  let integrationId: string;
  let proxied: { method: string | undefined; target: string }[];
  let resolutions = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const target = request.url ?? '/';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (target.endsWith('/connections')) {
        return send(200, {
          connections: [
            {
              id: 'x_test',
              integrationId,
              status: 'active',
              connectedByUserId: 'user_1',
              connectedAt: '2026-01-01T00:00:00Z',
              createdAt: '2026-01-01T00:00:00Z',
              accountLabel: 'test',
              displayName: null,
              resourceId: null,
            },
          ],
        });
      }
      if (target.endsWith('/integrations')) {
        return send(200, {
          integrations: [
            {
              id: integrationId,
              provider: 'twitter-v2',
              displayName: 'X',
              logoUrl: '',
              authType: 'OAUTH2',
              authFields: [],
              capabilities: { proxy: true, webhooks: false, mcp: false },
              surfaces: ['tools'],
              comingSoon: false,
              minConnectVersion: null,
            },
          ],
        });
      }
      if (target === '/v2/connections/x_test/proxy/2/users/12345') {
        proxied.push({ method: request.method, target });
        return send(200, { data: user });
      }
      send(404, { error: `unexpected request ${target}` });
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
    proxied = [];
  });

  it.each([
    { name: 'automatic discovery', providers: undefined },
    { name: 'explicit provider selection', providers: ['x'] },
    { name: 'pinned connection', providers: { x: { connectionId: 'x_test' } } },
  ] satisfies { name: string; providers: ToolsOptions['providers'] }[])(
    'resolves and executes Twitter tools for an x connection with $name',
    async ({ providers }) => {
      integrationId = 'x';
      await resolveAndExecute(providers);
    },
  );

  it('does not discover tools for a connection keyed twitter-v2', async () => {
    integrationId = 'twitter-v2';
    const resolved = await tools({
      projectId: `x_project_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    expect(Object.keys(resolved)).toEqual([]);
    expect(proxied).toEqual([]);
  });

  async function resolveAndExecute(providers: ToolsOptions['providers']) {
    const resolved = await tools({
      providers,
      projectId: `x_project_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    expect(Object.keys(resolved).filter(key => key.startsWith('twitter_v2_'))).toHaveLength(27);
    const tool = resolved.twitter_v2_get_user as
      | { execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown> }
      | undefined;
    if (!tool?.execute) throw new Error('twitter_v2_get_user was not resolved');
    const result = await tool.execute({ id: user.id }, { requestContext: new RequestContext() });
    expect(result).toEqual(user);
    expect(proxied).toEqual([{ method: 'GET', target: '/v2/connections/x_test/proxy/2/users/12345' }]);
  }
});
