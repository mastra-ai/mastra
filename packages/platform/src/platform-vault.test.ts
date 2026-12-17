import { once } from 'node:events';
import { createServer } from 'node:http';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformVault } from './platform-vault';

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
