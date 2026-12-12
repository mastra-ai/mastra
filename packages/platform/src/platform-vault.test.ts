import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { PlatformVault } from './platform-vault';

it('forwards only supported requests to the proxy without following redirects', async () => {
  const seen: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push([req.url, req.headers['x-sandbox-grant'], req.headers.authorization, body]);
    res.writeHead(302, { location: '/other' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing port');
    let grant = 0;
    const client = new PlatformVault({ proxyUrl: `http://127.0.0.1:${addr.port}`, getGrant: () => String(++grant) });
    await expect(client.fetch('https://api.github.com.invalid/user')).rejects.toThrow('origin');
    await client.fetch('https://api.github.com/user?page=1', { headers: { authorization: 'caller' } });
    await client.fetch('https://api.github.com/graphql', { method: 'POST', body: 'query' });
    const options = { proxyUrl: `http://127.0.0.1:${addr.port}`, getGrant: () => String(++grant) };
    const mapped = new PlatformVault({ ...options, routes: { 'code.example.org': '/internal/api' } });
    expect(() => new PlatformVault({ ...options, routes: { 'code.example.org': '/../admin' } })).toThrow('prefix');
    await expect(mapped.fetch('https://code.example.org.invalid/user')).rejects.toThrow('origin');
    await mapped.fetch('https://code.example.org/user?page=2', { headers: { authorization: 'caller' } });
    expect(seen).toEqual([
      ['/api/v3/user?page=1', '1', `Bearer ghp_placeholder${'0'.repeat(25)}`, ''],
      ['/api/graphql', '2', `Bearer ghp_placeholder${'0'.repeat(25)}`, 'query'],
      ['/internal/api/user?page=2', '3', undefined, ''],
    ]);
  } finally {
    server.close();
  }
});

it('leaves sandbox grants to egress injection', async () => {
  try {
    vi.stubEnv('SANDBOX_VAULT', '0');
    expect(() => new PlatformVault()).toThrow('proxyUrl');
    vi.stubEnv('SANDBOX_VAULT', '1');
    vi.stubEnv('GH_HOST', 'vault.test');
    expect(() => new PlatformVault({ proxyUrl: 'https://other.test' })).toThrow('getGrant');
    const send = vi.fn(async (_request: Request) => new Response());
    vi.stubGlobal('fetch', send);
    await new PlatformVault().fetch('https://api.github.com/user', { headers: { 'x-sandbox-grant': 'caller' } });
    const request = send.mock.calls[0]![0];
    expect(request.url).toBe('https://vault.test/api/v3/user');
    expect(request.headers.has('x-sandbox-grant')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
