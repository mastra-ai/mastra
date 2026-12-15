import { once } from 'node:events';
import { createServer } from 'node:http';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformVault, githubPlatformVault } from './platform-vault';

afterEach(() => vi.unstubAllEnvs());

it('does not treat ordinary GitHub CLI credentials as sandbox configuration', async () => {
  vi.stubEnv('SANDBOX_VAULT', '1');
  vi.stubEnv('GH_HOST', 'vault.test');
  vi.stubEnv('GH_TOKEN', 'personal');
  expect(() => new PlatformVault()).toThrow(/sandbox/);
  vi.stubEnv('GH_TOKEN', `ghp_placeholder${'0'.repeat(25)}`);
  await expect(new PlatformVault().fetch('https://unconfigured.test')).rejects.toThrow(/Unsupported/);
  vi.stubEnv('SANDBOX_VAULT', '0');
  expect(() => new PlatformVault()).toThrow(/sandbox/);
});

it('routes tool traffic through a custom proxy with fresh grants and no caller credentials', async () => {
  const server = createServer((req, res) => {
    res.end(JSON.stringify([req.url, req.headers['x-sandbox-grant'], req.headers.authorization, req.headers.cookie]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing address');
    let grant = 'first';
    const mastra = new Mastra({
      vault: new PlatformVault({
        proxyUrl: `http://127.0.0.1:${addr.port}`,
        adapters: [{ host: 'api.example.com', prefix: '/records' }],
        getGrant: () => grant,
      }),
    });
    const tool = createTool({
      id: 'lookup',
      description: 'Find a record',
      execute: async (_, ctx) => {
        if (!ctx?.vault) throw new Error('missing vault');
        const response = await ctx.vault.fetch('https://api.example.com/user?id=1', {
          headers: { authorization: 'private', cookie: 'private', 'x-sandbox-grant': 'forged' },
        });
        return response.json();
      },
    });
    for (grant of ['first', 'rotated'])
      expect(await tool.execute!({}, { mastra })).toEqual(['/records/user?id=1', grant, null, null]);
  } finally {
    server.close();
  }
});

it('maps GitHub API, GraphQL and git routes and forwards request bodies', async () => {
  const seen: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.method, req.url, req.headers['x-sandbox-grant'], body]);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing address');
    const vault = new PlatformVault({
      proxyUrl: `http://127.0.0.1:${addr.port}`,
      adapters: githubPlatformVault(),
      getGrant: () => 'grant',
    });
    await vault.fetch('https://api.github.com/graphql', { method: 'POST', body: '{"query":"{viewer{login}}"}' });
    await vault.fetch(new Request('https://api.github.com/repos/a/b/issues', { method: 'POST', body: 'issue' }));
    await vault.fetch('https://github.com/a/b.git/info/refs?service=git-upload-pack');
    expect(seen).toEqual([
      ['POST', '/api/graphql', 'grant', '{"query":"{viewer{login}}"}'],
      ['POST', '/api/v3/repos/a/b/issues', 'grant', 'issue'],
      ['GET', '/v1/vault/git/a/b.git/info/refs?service=git-upload-pack', 'grant', ''],
    ]);
  } finally {
    server.close();
  }
});
