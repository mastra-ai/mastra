import { once } from 'node:events';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { CredentialSource } from './source';
import { Vault, HmacGrantSigner } from './index';
import type { VaultGrant, VaultAuditRecord } from './index';

async function setup(revokeOnForward = true, resolve?: import('./index').CredentialSource['resolve']) {
  const db = new InMemoryStore();
  await db.init();
  const store = await db.getStore('vault');
  if (!store) throw new Error('missing vault');
  const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
  const grant: VaultGrant & { credential: Extract<VaultGrant['credential'], { type: 'source' }> } = {
    ...scope,
    owner: { kind: 'user', id: 'alice' },
    hosts: ['api.example.com'],
    id: 'grant',
    label: 'test',
    createdAt: new Date(),
    credential: { type: 'source', source: 'github', params: {} },
  };
  let allowed = true;
  let resolved = 0;
  const events: VaultAuditRecord[] = [];
  const engine = new Vault({
    storage: store,
    allowedHosts: ['api.example.com'],
    maxBodyBytes: 6,
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    authorization: {
      async authorize() {
        return allowed ? { ok: true, grant } : { ok: false, reason: 'disconnected' };
      },
    },
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'github',
        hosts: ['example.com', '*.example.com'],
        authorize: async () => true,
        resolve:
          resolve ??
          (async () => {
            return { headers: { authorization: `private-${++resolved}` }, expiresAt: new Date(Date.now() + 300000) };
          }),
      }),
    ],
    onAudit(event) {
      events.push(event);
      if (revokeOnForward && event.phase === 'forward') allowed = false;
    },
  });
  const token = await engine.startSession({
    ...scope,
    sessionId: 'test',
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
  });
  const request = { method: 'GET', url: new URL('https://api.example.com/user?code=sensitive') };
  return {
    store,
    engine,
    grant,
    token,
    request,
    events,
    deny() {
      allowed = false;
    },
  };
}

it('enforces live policy even on credential cache hits', async () => {
  const { engine, token, request, deny } = await setup();
  for (let i = 0; i < 2; i++)
    expect(await engine.check({ token, request })).toMatchObject({ ok: true, headers: { authorization: 'private-1' } });
  expect(
    await engine.check({ token, request: { method: 'POST', url: new URL('https://api.example.com/other?q=2') } }),
  ).toMatchObject({ ok: true, headers: { authorization: 'private-1' } });
  deny();
  expect(await engine.check({ token, request })).toMatchObject({ ok: false, rejection: 'policy_denied' });
  await engine.endSession({ sessionId: 'test', reason: 'closed' });
  expect(await engine.check({ token, request })).toMatchObject({ ok: false, rejection: 'inactive', detail: 'closed' });
});
it('rejects mismatched policy grants and invalid signatures', async () => {
  const { engine, token, request, grant } = await setup();
  expect(await engine.check({ token: token + 'x', request })).toMatchObject({ ok: false, status: 401 });
  for (const change of [
    { orgId: 'other' },
    { environmentId: 'dev' },
    { projectId: 'other' },
    { hosts: ['example.com'] },
    { owner: { kind: 'user', id: 'bob' } },
    { revokedAt: new Date() },
  ]) {
    const original = structuredClone(grant);
    Object.assign(grant, change);
    expect(await engine.check({ token, request })).toMatchObject({ ok: false, status: 403 });
    Object.assign(grant, original);
  }
});
it('stops dispatch when policy changes during audit and omits sensitive data', async () => {
  const { engine, token, request, events } = await setup();
  using dispatch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const response = await engine.fetch({ token, request: new Request(request.url) });
  expect(dispatch).not.toHaveBeenCalled();
  expect(response.status).toBe(403);
  expect(events.map(e => e.phase)).toEqual(['forward', 'result']);
  expect(JSON.stringify(events)).not.toMatch(/sensitive|private-/);
});
it.each(['gzip', 'x-custom', 'gzip, x-custom'])(
  'replays a capped upload and preserves response semantics for %s',
  async encoding => {
    const refreshes: boolean[] = [];
    const { engine, token, request, events } = await setup(false, async ({ request, forceRefresh }) => {
      request.url.hostname = 'other.example.com';
      refreshes.push(forceRefresh);
      if (refreshes.length > 1 && !forceRefresh) throw new Error('stale');
      return { headers: { authorization: `private-${refreshes.length}` } };
    });
    const received: unknown[] = [];
    const server = createServer(async (req, res) => {
      let data = '';
      for await (const chunk of req) data += chunk;
      received.push([
        req.method,
        req.url,
        req.headers.authorization,
        req.headers.cookie,
        req.headers['accept-encoding'],
        req.headers['x-mastra-vault-token'],
        data,
      ]);
      res.writeHead(received.length === 1 ? 401 : 200, {
        'content-encoding': encoding,
        'content-length': gzipSync('done').length,
        'set-cookie': 'secret',
        authorization: 'secret',
      });

      res.end(gzipSync('done'));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    // Route the approved default-port URL to the ephemeral test listener only at the transport boundary.
    const transport = globalThis.fetch;
    const route = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input));
      if (url.origin !== request.url.origin) throw new Error('Unexpected origin');
      return transport(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
    });
    try {
      const result = await engine.fetch({
        token,
        request: new Request(request.url, {
          method: 'POST',
          headers: {
            'accept-encoding': 'zstd, x-custom',
            cookie: 'private',
            authorization: 'caller',
            'x-mastra-vault-token': token,
          },
          body: 'upload',
        }),
      });
      expect(result.status).toBe(200);
      expect(refreshes).toEqual([false, true]);
      if (encoding === 'gzip') {
        expect(result.headers.has('content-encoding')).toBe(false);
        expect(result.headers.has('content-length')).toBe(false);
        expect(await result.text()).toBe('done');
      } else {
        const encoded = gzipSync('done');
        expect(result.headers.get('content-encoding')).toBe(encoding);
        expect(result.headers.get('content-length')).toBe(String(encoded.length));
        expect(Buffer.from(await result.arrayBuffer())).toEqual(encoded);
      }
      expect(result.headers.has('set-cookie')).toBe(false);
      expect(result.headers.has('authorization')).toBe(false);
      expect(received).toEqual(
        ['private-1', 'private-2'].map(value => [
          'POST',
          '/user?code=sensitive',
          value,
          undefined,
          'gzip, deflate, br',
          undefined,
          'upload',
        ]),
      );
      expect(events.filter(e => e.phase === 'result').map(e => e.status)).toEqual([401, 200]);
    } finally {
      route.mockRestore();
      server.close();
      server.closeAllConnections();
    }
  },
);

it.each([
  'https://other.example.com',
  'http://api.example.com',
  'https://api.example.com:8443',
  'https://alice@api.example.com',
])('rejects disallowed destination %s', async url => {
  const { engine, token } = await setup();
  expect(await engine.check({ token, request: { method: 'GET', url: new URL(url) } })).toMatchObject({
    ok: false,
    rejection: 'host_not_allowed',
  });
});
it('caps uploads even without a declared length', async () => {
  const { engine, token, request } = await setup(false);
  expect(
    (await engine.fetch({ token, request: new Request(request.url, { method: 'POST', body: '1234567' }) })).status,
  ).toBe(413);
});
it('admits one concurrent session creator per ID', async () => {
  const { engine } = await setup();
  const create = () =>
    engine.startSession({
      sessionId: 'race',
      orgId: 'org',
      principal: { userId: 'alice' },
      target: { type: 'server', serverId: 'api' },
    });
  expect((await Promise.allSettled([create(), create()])).filter(result => result.status === 'fulfilled')).toHaveLength(
    1,
  );
});

it.each([false, true])('blocks expiry during resolution (retry: %s)', async retry => {
  using dispatch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { engine, token, request } = await setup(false, async ({ forceRefresh }) => {
      if (forceRefresh === retry) vi.setSystemTime(Date.now() + 400000);
      return { headers: { authorization: 'private' } };
    });
    expect((await engine.fetch({ token, request: new Request(request.url) })).status).toBe(401);
    expect(dispatch).toHaveBeenCalledTimes(Number(retry));
  } finally {
    vi.useRealTimers();
  }
});
it('preserves HEAD representation headers', async () => {
  using dispatch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { headers: { 'content-encoding': 'gzip', 'content-length': '50' } }));
  const { engine, token, request } = await setup(false);
  const result = await engine.fetch({ token, request: new Request(request.url, { method: 'HEAD' }) });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(result.headers.get('content-encoding')).toBe('gzip');
  expect(result.headers.get('content-length')).toBe('50');
});
it('validates stored credentials and matches wildcard subdomains only', async () => {
  const { store, token } = await setup();
  const engine = new Vault({
    storage: store,
    encryptionKey: 'e'.repeat(32),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        params: z.record(z.string(), z.unknown()),
        id: 'github',
        hosts: ['example.com', '*.example.com'],
        authorize: async () => true,
        async resolve() {
          return { headers: { authorization: 'private' } };
        },
      }),
    ],
  });
  const input = {
    orgId: 'org',
    projectId: 'project',
    environmentId: 'prod',
    userId: 'alice',
    hosts: ['*.example.com'],
    label: 'test',
  };
  for (const value of [new Map(), new Date(), NaN, undefined])
    await expect(
      engine.grants.create({ ...input, credential: { type: 'source', source: 'github', params: { nested: [value] } } }),
    ).rejects.toThrow(/JSON/);
  await expect(
    engine.grants.create({ ...input, credential: { type: 'static', header: 'bad name', secret: 'secret' } }),
  ).rejects.toThrow();
  await engine.grants.create({
    ...input,
    credential: { type: 'source', source: 'github', params: { nested: [true, null, 1] } },
  });
  for (const host of ['api.example.com', 'example.com', 'notexample.com'])
    expect((await engine.check({ token, request: { method: 'GET', url: new URL(`https://${host}`) } })).ok).toBe(
      host === 'api.example.com',
    );
});
