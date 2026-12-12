import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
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
    expect(seen).toEqual([
      ['/api/v3/user?page=1', '1', `Bearer ghp_placeholder${'0'.repeat(25)}`, ''],
      ['/api/graphql', '2', `Bearer ghp_placeholder${'0'.repeat(25)}`, 'query'],
    ]);
  } finally {
    server.close();
  }
});
