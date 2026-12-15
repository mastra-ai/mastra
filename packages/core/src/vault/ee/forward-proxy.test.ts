import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { HmacGrantSigner, Vault } from '@internal/auth/vault';
import { it, expect } from 'vitest';
import { createVaultForwardProxy } from './forward-proxy';

const run = promisify(execFile);
it('routes a CLI request through the sandbox grant until revocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-cli-'));
  const cert = join(dir, 'cert.pem'),
    key = join(dir, 'key.pem');
  try {
    await run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=api.test',
      '-addext',
      'subjectAltName=DNS:api.test,IP:127.0.0.1',
      '-days',
      '1',
    ]);
    const tls = { cert: await readFile(cert), key: await readFile(key) };
    const seen: string[] = [];
    const vault = new Vault({
      signer: new HmacGrantSigner([{ id: 'test', secret: 'a'.repeat(32) }]),
      onAudit: () => {},
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === 'POST')
          return new Response(await request.text(), { status: request.headers.has('expect') ? 400 : 200 });
        seen.push(`${request.url} ${request.headers.get('authorization')}`);
        return new Response('profile');
      },
    });
    const binding = await vault.bindSandbox({
      sandboxId: 'cli',
      orgId: 'org',
      userId: 'user',
      proxyUrl: 'https://vault.test',
      delivery: { type: 'egressProxy', address: 'vault.test:1080' },
    });
    const grant = await binding.grants.add({
      label: 'api',
      hosts: ['api.test'],
      credential: { type: 'static', secret: 'test-value', prefix: 'Bearer ' },
    });
    const proxy = createVaultForwardProxy({ vault, tls, destinations: new Map([['api.test', tls]]) });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    try {
      const address = proxy.address();
      if (!address || typeof address === 'string') throw new Error('Missing TCP address');
      const { username, password } = binding.config.egressProxy!;
      const cli = (...args: string[]) =>
        run('curl', [
          '-q',
          '-fsS',
          '--max-time',
          '4',
          '--noproxy',
          '',
          '--proxy',
          `https://127.0.0.1:${address.port}`,
          '--proxy-user',
          `${username}:${password}`,
          '--proxy-cacert',
          cert,
          '--cacert',
          cert,
          ...args,
          'https://api.test/user',
        ]);
      const socks = async (name = username, secret = password, host = 'api.test') => {
        const socket = connect({ host: '127.0.0.1', port: address.port, ca: tls.cert });
        try {
          await once(socket, 'secureConnect');
          const exchange = async (bytes: number[]) => {
            socket.write(Buffer.from(bytes));
            const [reply] = await once(socket, 'data');
            return reply;
          };
          const field = (value: string) => [Buffer.byteLength(value), ...Buffer.from(value)];
          expect(await exchange([5, 1, 2])).toEqual(Buffer.from([5, 2]));
          expect(await exchange([1, ...field(name), ...field(secret)])).toEqual(Buffer.from([1, 0]));
          const reply = await exchange([5, 1, 0, 3, ...field(host), 1, 187]);
          return reply[1];
        } finally {
          socket.destroy();
        }
      };
      const server = await vault.bind({
        target: { type: 'server', id: 'app' },
        orgId: 'org',
        userId: 'user',
        proxyUrl: 'https://vault.test',
        delivery: { type: 'remote' },
      });
      try {
        await server.grants.add({
          label: 'api',
          hosts: ['api.test'],
          credential: { type: 'static', secret: 'server' },
        });
        expect(await socks(server.id, server.config.env.MASTRA_VAULT_TOKEN!)).toBe(2);
      } finally {
        await server.revoke();
      }
      expect(await socks('wrong')).toBe(2);
      await binding.grants.add({
        label: 'other',
        hosts: ['other.test'],
        credential: { type: 'static', secret: 'other' },
      });
      expect(await socks(username, password, 'other.test')).toBe(2);
      expect(await socks()).toBe(0);
      expect((await cli('-H', 'Expect: 100-continue', '--data', 'payload')).stdout).toBe('payload');
      expect((await cli()).stdout).toBe('profile');
      await binding.grants.revoke({ grantId: grant.id });
      expect(await socks()).toBe(2);
      await expect(cli()).rejects.toThrow(/403/);
      expect(seen).toEqual(['https://api.test/user Bearer test-value']);
    } finally {
      proxy.close();
      await binding.revoke();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
