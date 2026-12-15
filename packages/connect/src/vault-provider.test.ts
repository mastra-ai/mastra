import { once } from 'node:events';
import { createServer } from 'node:http';
import { HmacGrantSigner, Vault } from '@mastra/core/vault/ee';
import { expect, it } from 'vitest';
import { MastraConnectProvider } from './vault-provider.js';

it('keeps Attio off the sandbox and stops issuing GitHub credentials after disconnect', async () => {
  const accounts = ['github', 'attio'].map(id => ({ id, integrationId: id, status: 'active', resourceId: 'alice' }));
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    res.setHeader('content-type', 'application/json');
    if (url.pathname.endsWith('/connections')) return res.end(JSON.stringify({ connections: accounts }));
    res.end(JSON.stringify({ type: 'api_key', apiKey: url.pathname.split('/')[3] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('No port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const connect = new MastraConnectProvider({ orgId: 'org', projectId: 'p', accessToken: 'project', baseUrl });
    const vault = new Vault({
      connections: [connect],
      signer: new HmacGrantSigner([{ id: 'k', secret: 'k'.repeat(32) }]),
      onAudit: () => {},
    });
    const options = { orgId: 'org', userId: 'alice', proxyUrl: baseUrl, delivery: { type: 'local' as const } };
    const worker = await vault.bind({ ...options, target: { type: 'server', id: 'worker' } });
    const box = await vault.bindSandbox({ ...options, sandboxId: 'box' });
    const github = await connect.getConnection({ connectionId: 'github', userId: 'alice' });
    await expect(connect.getConnection({ connectionId: 'github', userId: 'bob' })).rejects.toThrow('unavailable');
    for (const binding of [worker, box]) await binding.grants.add({ connection: github, hosts: ['api.github.com'] });
    await worker.grants.add({
      connection: await connect.getConnection({ connectionId: 'attio', userId: 'alice' }),
      hosts: ['api.attio.com'],
    });
    const check = (binding: typeof worker, host: string) =>
      vault.check({
        token: binding.config.env.MASTRA_VAULT_TOKEN,
        request: { method: 'GET', url: new URL(`https://${host}`) },
      });
    expect(await check(worker, 'api.attio.com')).toMatchObject({
      ok: true,
      headers: { authorization: 'Bearer attio' },
    });
    expect((await check(box, 'api.attio.com')).ok).toBe(false);
    expect(await check(box, 'api.github.com')).toMatchObject({ ok: true, headers: { authorization: 'Bearer github' } });
    accounts[0]!.status = 'revoked';
    expect((await check(box, 'api.github.com')).ok).toBe(false);
  } finally {
    server.close();
  }
});
