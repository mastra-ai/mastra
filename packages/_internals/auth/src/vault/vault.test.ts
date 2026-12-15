/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { describe, expect, it } from 'vitest';
import { HmacGrantSigner, InMemoryVaultStore, Vault } from './index';
import type { CredentialSource, VaultAuditRecord, VaultOptions } from './index';

const signer = new HmacGrantSigner([{ id: 'a', secret: 'a'.repeat(32) }]);

it('routes grants by source id in a shared session', async () => {
  const ids = ['first', 'second'];
  const vault = new Vault({
    signer,
    sources: ids.map(id => ({ id, resolve: async () => ({ headers: { authorization: id } }) })),
    fetch: async (input, init) => new Response(new Request(input, init).headers.get('authorization')),
  });
  const scope = { organizationId: 'org', userId: 'u' };
  const token = await vault.startSession({ orgId: 'org', user: { kind: 'user', id: 'u' } });
  for (const source of ids) {
    const host = `${source}.test`;
    await vault.grants.create({
      ...scope,
      credential: { label: source, hosts: [host], credential: { type: 'source', source } },
    });
    const response = await vault.fetch({ token, request: new Request(`https://${host}`) });
    expect(await response.text()).toBe(source);
  }
});

function setup(sources: CredentialSource[] = [], options: Pick<VaultOptions, 'connections' | 'maxBodyBytes'> = {}) {
  const upstream: Request[] = [];
  const audits: VaultAuditRecord[] = [];
  let status = 200;
  const vault = new Vault({
    signer,
    sources,
    connections: options.connections,
    maxBodyBytes: options.maxBodyBytes,
    onAudit: r => audits.push(r),
    fetch: (async (url: URL, init: RequestInit) => {
      upstream.push(new Request(url, init));
      return new Response('ok', { status: status, headers: { 'set-cookie': 'x=1', 'x-up': '1' } });
    }) as typeof fetch,
  });
  return { vault, upstream, audits, setStatus: (s: number) => (status = s) };
}

const session = { orgId: 'org1', user: { kind: 'user', id: 'u1' }, agent: { kind: 'agent', id: 'a1' } } as const;

describe('Vault', () => {
  it('attaches a static grant and strips caller credentials and cookies', async () => {
    const { vault, upstream, audits } = setup();
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'gh',
      hosts: ['api.github.com'],
      credential: { type: 'static', secret: 'ghp_x', prefix: 'Bearer ' },
    });
    const token = await vault.startSession(session);
    const res = await vault.fetch({
      token,
      request: new Request('https://api.github.com/user?secret=1', {
        headers: { authorization: 'Bearer leak', cookie: 'c' },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(upstream[0]!.headers.get('authorization')).toBe('Bearer ghp_x');
    expect(upstream[0]!.headers.get('cookie')).toBeNull();
    expect(audits[0]).toMatchObject({ host: 'api.github.com', path: '/user', status: 200, orgId: 'org1' });
  });

  it('prefers agent grants over user and org grants', async () => {
    const { vault } = setup();
    const base = { orgId: 'org1', label: 'x', hosts: ['*.example.com'] };
    await vault.addGrant({
      ...base,
      owner: { kind: 'org', id: 'org1' },
      credential: { type: 'static', secret: 'org' },
    });
    await vault.addGrant({ ...base, owner: session.user, credential: { type: 'static', secret: 'user' } });
    await vault.addGrant({ ...base, owner: session.agent, credential: { type: 'static', secret: 'agent' } });
    const token = await vault.startSession(session);
    const d = await vault.check({ token, request: { method: 'GET', url: new URL('https://api.example.com/') } });
    expect(d.ok && d.headers.authorization).toBe('agent');
    const apex = await vault.check({ token, request: { method: 'GET', url: new URL('https://example.com/') } });
    expect(apex).toMatchObject({ ok: false, rejection: 'no_credential' });
  });

  it('rejects bad tokens, ended sessions, http and revoked grants', async () => {
    const { vault, upstream } = setup();
    const grant = await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'static', secret: 's' },
    });
    const token = await vault.startSession(session);
    const url = new URL('https://api.x.com/');
    expect(await vault.check({ token: null, request: { method: 'GET', url } })).toMatchObject({
      rejection: 'missing_token',
      status: 401,
    });
    expect(await vault.check({ token: token.slice(0, -2) + 'AA', request: { method: 'GET', url } })).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(await vault.check({ token, request: { method: 'GET', url: new URL('http://api.x.com/') } })).toMatchObject({
      rejection: 'host_not_allowed',
    });
    const other = new Vault({ signer: new HmacGrantSigner([{ id: 'a', secret: 'b'.repeat(32) }]) });
    expect(await other.check({ token, request: { method: 'GET', url } })).toMatchObject({ rejection: 'bad_signature' });

    expect(await vault.revokeGrant({ owner: session.user, orgId: 'org1', grantId: grant.id })).toBe(true);
    expect(await vault.check({ token, request: { method: 'GET', url } })).toMatchObject({ rejection: 'no_credential' });

    const sessionId = (await vault.store.listGrants({ owner: session.user, orgId: 'org1' })).length; // no live grants left
    expect(sessionId).toBe(0);
    const t2 = await vault.startSession({ ...session, sessionId: 's2' });
    await vault.endSession({ sessionId: 's2' });
    expect(await vault.check({ token: t2, request: { method: 'GET', url } })).toMatchObject({ rejection: 'inactive' });
    expect(upstream).toHaveLength(0);
  });

  it('caches source credentials and refreshes once on upstream 401', async () => {
    let calls = 0;
    const source: CredentialSource = {
      id: 'oauth',
      async resolve({ forceRefresh }) {
        calls++;
        return {
          headers: { authorization: `Bearer t${calls}${forceRefresh ? 'r' : ''}` },
          expiresAt: new Date(Date.now() + 3600_000),
        };
      },
    };
    const { vault, upstream, setStatus } = setup([source]);
    await expect(
      vault.addGrant({
        orgId: 'org1',
        owner: session.user,
        label: 'x',
        hosts: ['api.x.com'],
        credential: { type: 'source', source: 'nope' },
      }),
    ).rejects.toThrow(/Unknown credential source/);
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'source', source: 'oauth' },
    });
    const token = await vault.startSession(session);

    await vault.fetch({ token, request: new Request('https://api.x.com/a') });
    await vault.fetch({ token, request: new Request('https://api.x.com/b') });
    expect(calls).toBe(1);

    setStatus(401);
    const res = await vault.fetch({
      token,
      request: new Request('https://api.x.com/c', { method: 'POST', body: 'hi' }),
    });
    expect(res.status).toBe(401);
    expect(calls).toBe(2);
    expect(upstream.map(r => r.headers.get('authorization'))).toEqual([
      'Bearer t1',
      'Bearer t1',
      'Bearer t1',
      'Bearer t2r',
    ]);
    expect(await upstream[3]!.text()).toBe('hi');
  });

  it('accepts a registered custom source whose id begins with connection:', async () => {
    const source: CredentialSource = {
      id: 'connection:custom-broker',
      resolve: async () => ({ headers: { authorization: 'Bearer custom' } }),
    };
    const { vault, upstream } = setup([source]);
    const grant = await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'custom',
      hosts: ['api.x.com'],
      credential: { type: 'source', source: source.id },
    });
    expect(grant.credential).toEqual({ type: 'source', source: source.id, params: {} });
    const token = await vault.startSession(session);
    const res = await vault.fetch({ token, request: new Request('https://api.x.com/') });
    expect(res.status).toBe(200);
    expect(upstream[0]!.headers.get('authorization')).toBe('Bearer custom');
  });

  it('rejects direct grants for a source generated by a registered connection provider', async () => {
    const { vault } = setup([], {
      connections: [
        {
          id: 'connect',
          orgId: 'org1',
          allowedHosts: () => ['api.github.com'],
          getConnection: async () => ({ providerId: 'connect', connectionId: 'c1', integrationId: 'github' }),
          authorize: async () => ({ headers: { authorization: 'Bearer connected' } }),
        },
      ],
    });
    await expect(
      vault.addGrant({
        orgId: 'org1',
        owner: session.user,
        label: 'github',
        hosts: ['api.github.com'],
        credential: {
          type: 'source',
          source: 'connection:connect',
          params: { connectionId: 'c1', integrationId: 'github' },
        },
      }),
    ).rejects.toThrow('Use a binding connection reference');
  });

  it('returns 502 when a source throws', async () => {
    const { vault } = setup([{ id: 'bad', resolve: async () => Promise.reject(new Error('boom')) }]);
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'source', source: 'bad' },
    });
    const token = await vault.startSession(session);
    const res = await vault.fetch({ token, request: new Request('https://api.x.com/') });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('boom');
    const decision = await vault.check({ token, request: { method: 'GET', url: new URL('https://api.x.com/') } });
    expect(decision).toMatchObject({ ok: false, rejection: 'source_failed' });
    expect(!decision.ok && (decision.error as Error).message).toBe('boom');
  });

  it('reports why a session is inactive', async () => {
    const store = new InMemoryVaultStore();
    await store.saveSession({ ...session, sessionId: 's1', active: false, inactiveReason: 'destroyed' });
    const vault = new Vault({ store, signer });
    const decision = await vault.check({
      token: await vault.mintToken({ sessionId: 's1' }),
      request: {
        method: 'GET',
        url: new URL('https://api.x.com/'),
      },
    });
    expect(decision).toMatchObject({ ok: false, status: 401, rejection: 'inactive', detail: 'destroyed' });
  });

  it('reads the session id from a custom token claim', async () => {
    const store = new InMemoryVaultStore();
    await store.saveSession({ ...session, sessionId: 'sb1', active: true });
    const custom = new Vault({ store, signer, tokenClaim: 'sandboxId' });
    const token = await custom.mintToken({ sessionId: 'sb1' });
    const [, , payload] = token.split('.');
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toEqual({ sandboxId: 'sb1' });
    const target = { method: 'GET', url: new URL('https://api.x.com/') };
    expect(await custom.check({ token, request: target })).toMatchObject({ rejection: 'no_credential' });
    expect(await new Vault({ store, signer }).check({ token, request: target })).toMatchObject({
      rejection: 'malformed',
    });
  });

  it('works with a store that has no sessions api', async () => {
    const store = new InMemoryVaultStore();
    await store.saveSession({ ...session, sessionId: 'sb1', active: true });
    const vault = new Vault({
      store: {
        ...store,
        getSession: id => store.getSession(id),
        saveSession: undefined,
        addGrant: g => store.addGrant(g),
        listGrants: query => store.listGrants(query),
        revokeGrant: query => store.revokeGrant(query),
        findGrant: q => store.findGrant(q),
      },
      signer,
    });
    await expect(vault.startSession(session)).rejects.toThrow();
    const token = await vault.mintToken({ sessionId: 'sb1' });
    expect(await vault.check({ token, request: { method: 'GET', url: new URL('https://api.x.com/') } })).toMatchObject({
      rejection: 'no_credential',
    });
  });

  it('returns 413 for a body over the cap before reading or forwarding it', async () => {
    const { vault, upstream } = setup();
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'static', secret: 'static' },
    });
    const token = await vault.startSession(session);
    const body = new ReadableStream({
      pull(controller) {
        controller.close();
      },
    });

    const request = new Request('https://api.x.com/user', {
      method: 'POST',
      headers: { 'content-length': String(1024 * 1024 + 1) },
      body,
      duplex: 'half',
    });
    expect(request.headers.get('content-length')).toBe(String(1024 * 1024 + 1));

    const res = await vault.fetch({ token, request });

    expect(res.status).toBe(413);
    expect(request.bodyUsed).toBe(false);
    expect(upstream).toHaveLength(0);
  });

  it('returns 413 when a source-backed body exceeds the cap during the replay buffer', async () => {
    const source: CredentialSource = {
      id: 'oauth',
      resolve: async () => ({ headers: { authorization: 'Bearer t1' } }),
    };
    const { vault, upstream } = setup([source], { maxBodyBytes: 4 });
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'source', source: 'oauth' },
    });
    const token = await vault.startSession(session);

    const res = await vault.fetch({
      token,
      request: new Request('https://api.x.com/user', { method: 'POST', body: 'hello' }),
    });

    expect(res.status).toBe(413);
    expect(upstream).toHaveLength(0);
  });

  it('uses a custom limit for a declared body above the default cap', async () => {
    const { vault, upstream } = setup([], { maxBodyBytes: 8 });
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'static', secret: 'static' },
    });
    const token = await vault.startSession(session);
    const over = await vault.fetch({
      token,
      request: new Request('https://api.x.com/user', {
        method: 'POST',
        headers: { 'content-length': '9' },
        body: new ReadableStream({
          pull(controller) {
            controller.close();
          },
        }),
        duplex: 'half',
      }),
    });
    const under = await vault.fetch({
      token,
      request: new Request('https://api.x.com/user', { method: 'POST', body: 'hello' }),
    });

    expect(over.status).toBe(413);
    expect(under.status).toBe(200);
    expect(await under.text()).toBe('ok');
    expect(upstream).toHaveLength(1);
  });

  it('returns 413 for an undeclared body that exceeds the cap before forwarding', async () => {
    const { vault, upstream } = setup([], { maxBodyBytes: 4 });
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'static', secret: 'static' },
    });
    const token = await vault.startSession(session);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello'));
        controller.close();
      },
    });
    const request = new Request('https://api.x.com/user', { method: 'POST', body, duplex: 'half' });
    request.headers.delete('content-length');

    const res = await vault.fetch({ token, request });

    expect(request.headers.get('content-length')).toBeNull();
    expect(res.status).toBe(413);
    expect(upstream).toHaveLength(0);
  });

  it('returns 413 when a streamed body exceeds its declared length and the cap', async () => {
    let reads = 0;
    const vault = new Vault({
      signer,
      maxBodyBytes: 4,
      fetch: async (_url, init) => {
        if (init?.body instanceof ReadableStream) {
          const reader = init.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            reads += value?.byteLength ?? 0;
          }
        }
        return new Response('ok');
      },
    });
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'x',
      hosts: ['api.x.com'],
      credential: { type: 'static', secret: 'static' },
    });
    const token = await vault.startSession(session);
    const request = new Request('https://api.x.com/user', {
      method: 'POST',
      headers: { 'content-length': '2' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('hello'));
          controller.close();
        },
      }),
      duplex: 'half',
    });

    const res = await vault.fetch({ token, request });

    expect(res.status).toBe(413);
    expect(reads).toBeLessThanOrEqual(4);
  });

  it('attaches a credential on the default port and denies another port before grant lookup', async () => {
    const store = new InMemoryVaultStore();
    const findGrant = store.findGrant.bind(store);
    let lookups = 0;
    store.findGrant = async query => {
      lookups += 1;
      return findGrant(query);
    };
    const vault = new Vault({ signer, store });
    await vault.addGrant({
      orgId: 'org1',
      owner: session.user,
      label: 'example',
      hosts: ['api.example.com'],
      credential: { type: 'static', secret: 'secret' },
    });
    const token = await vault.startSession(session);
    lookups = 0;

    const allowed = await vault.check({
      token,
      request: { method: 'GET', url: new URL('https://api.example.com:443/user') },
    });
    expect(allowed).toMatchObject({ ok: true, headers: { authorization: 'secret' } });
    expect(lookups).toBe(1);

    lookups = 0;
    const denied = await vault.check({
      token,
      request: { method: 'GET', url: new URL('https://api.example.com:8443/user') },
    });
    expect(denied).toMatchObject({ ok: false, status: 403, rejection: 'host_not_allowed' });
    expect(lookups).toBe(0);
  });
});

it('rechecks the agent on every server request and fences revoked bindings', async () => {
  const vault = new Vault({
    signer,
    onAudit: () => {},
    serverIdentity: {
      audience: 'service',
      identity: {
        async verifyToken({ token, audience }) {
          return {
            provider: 'test',
            subject: token,
            organizationId: 'org',
            scopes: [],
            claims: {},
            expiresAt: new Date(Date.now() + (audience === 'service' ? 30000 : -1)),
          };
        },
      },
    },
  });
  const binding = await vault.bind({
    target: { type: 'server', id: 'app' },
    orgId: 'org',
    agentId: 'bot',
    proxyUrl: 'https://proxy.test',
    delivery: { type: 'identity', subject: 'bot-sub' },
  });
  expect(binding.config.env.MASTRA_VAULT_TOKEN).toBeUndefined();
  const check = (token: string) =>
    vault.check({
      token: `agent:${binding.id}:${token}`,
      request: { url: new URL('https://api.test'), method: 'GET' },
    });
  expect(await check('wrong')).toMatchObject({ status: 401 });
  expect(await check('bot-sub')).toMatchObject({ status: 403 });
  await binding.revoke();
  expect(await check('bot-sub')).toMatchObject({ status: 401 });
});

it('delivers a revocable proxy session outside the sandbox environment', async () => {
  const vault = new Vault({ signer, onAudit: () => {} });
  const binding = await vault.bindSandbox({
    sandboxId: 'box',
    orgId: 'org',
    userId: 'user',
    proxyUrl: 'https://vault.test',
    delivery: { type: 'egressProxy', address: 'vault.test:1080' },
  });
  const { egressProxy, env } = binding.config;
  expect(egressProxy).toMatchObject({ address: 'vault.test:1080', username: binding.id, tls: true });
  expect(JSON.stringify(env)).not.toContain(egressProxy!.password);
  const check = () =>
    vault.check({ token: egressProxy!.password, request: { url: new URL('https://api.test'), method: 'GET' } });
  expect(await check()).toMatchObject({ status: 403 });
  await binding.renew();
  expect(await check()).toMatchObject({ status: 401 });
});
