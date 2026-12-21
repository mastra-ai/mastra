import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { CredentialSource } from './source';
import { Vault, HmacGrantSigner } from './index';

it.each([
  { type: 'server', serverId: 'server' },
  { type: 'sandbox', sandboxId: 'sandbox' },
] as const)('fences stale $type tokens across broker recovery', async target => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const broker = () =>
    new Vault({
      storage,
      encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
      signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
      onAudit: () => {},
    });
  const options = {
    orgId: 'org',
    userId: 'user',
    projectId: 'project',
    environmentId: 'prod',
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
    target,
  } as const;
  const first = broker();
  const binding = await first.bind(options);
  const grant = await binding.grants.add({
    hosts: ['api.example.com'],
    label: 'example',
    credential: { type: 'static', secret: 'private' },
  });
  expect(JSON.stringify(grant)).not.toContain('private');
  const check = (token: string | undefined) =>
    first.check({ token, request: { url: new URL('https://api.example.com'), method: 'GET' } });
  const old = binding.config.env.MASTRA_VAULT_TOKEN;
  expect(await check(old)).toMatchObject({ ok: true, headers: { authorization: 'private' } });
  const recovery = { ...options, bindingId: binding.id };
  for (const change of [
    { environmentId: 'dev' },
    { projectId: 'other' },
    { orgId: 'other' },
    { userId: 'other' },
    { proxyUrl: 'https://other.example.com' },
  ])
    await expect(broker().getBinding({ ...recovery, ...change })).rejects.toThrow('unavailable');
  const tokens = await Promise.all([broker().recoverBindingToken(recovery), broker().recoverBindingToken(recovery)]);
  for (const recovered of tokens) {
    expect(await check(recovered ?? undefined)).toMatchObject({ ok: true });
  }
  expect(await check(old)).toMatchObject({ ok: true });
  await expect(broker().recoverBindingToken({ ...recovery, orgId: 'other' })).rejects.toThrow('unavailable');
  const restored = await broker().getBinding(recovery);
  const token = (await restored.renew()).env.MASTRA_VAULT_TOKEN;
  expect(await check(old)).toMatchObject({ ok: false });
  expect(await check(token)).toMatchObject({ ok: true });
  await restored.taint({ reason: 'ended' });
  expect(await check(token)).toMatchObject({ ok: false });
  await expect(binding.renew()).rejects.toThrow('revoked');
});

it('honors a longer finite sandbox lease across pause but checks policy and retirement', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const broker = () =>
    new Vault({
      storage,
      encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
      signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
      sources: [
        new CredentialSource({
          runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
          id: 'example',
          hosts: ['example.com', '*.example.com'],
          authorize: async () => true,
          async resolve() {
            return { headers: { authorization: 'private' } };
          },
        }),
      ],
      onAudit: () => {},
    });
  const options = {
    orgId: 'org',
    userId: 'alice',
    target: { type: 'sandbox', sandboxId: 'box' },
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
  } as const;
  const durable = { ...options, session: { ttlMs: 172800000 } } as const;
  const vault = broker();
  const parent = await vault.grants.create({
    orgId: 'org',
    userId: 'alice',
    label: 'example',
    hosts: ['api.example.com'],
    credential: { type: 'source', source: 'example' },
  });
  const binding = await vault.bind(durable);
  await binding.grants.add({
    label: 'example',
    hosts: ['api.example.com'],
    credential: { type: 'parent', grantId: parent.id },
  });
  const defaults = [
    await vault.bind(options),
    await vault.bind({ ...options, target: { type: 'server', serverId: 'server' } }),
  ];
  const token = binding.config.env.MASTRA_VAULT_TOKEN;
  const resumed = broker();
  const check = (value: string | undefined) =>
    resumed.check({ token: value, request: { url: new URL('https://api.example.com'), method: 'GET' } });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 86400000);
    expect(await check(token)).toMatchObject({ ok: true });
    for (const other of defaults)
      expect(await check(other.config.env.MASTRA_VAULT_TOKEN)).toMatchObject({ status: 401 });
    await expect(resumed.getBinding({ ...options, bindingId: binding.id })).rejects.toThrow('unavailable');
    const restored = await resumed.getBinding({ ...durable, bindingId: binding.id });
    const next = (await restored.renew()).env.MASTRA_VAULT_TOKEN;
    expect(await check(token)).toMatchObject({ status: 401 });
    expect(await check(next)).toMatchObject({ ok: true });
    await vault.grants.revoke({ orgId: 'org', userId: 'alice', grantId: parent.id });
    expect(await check(next)).toMatchObject({ status: 403 });
    await restored.revoke();
    expect(await check(next)).toMatchObject({ status: 401 });
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes cached source grants, serializes rotation and clears grants on revoke', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  let calls = 0;
  const vault = new Vault({
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    storage,
    signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
    onAudit: () => {},
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'example',
        hosts: ['example.com', '*.example.com'],
        authorize: async () => true,
        async resolve() {
          return { headers: { authorization: String(++calls) }, expiresAt: new Date(Date.now() + 3600000) };
        },
      }),
    ],
  });
  const options = {
    orgId: 'org',
    userId: 'user',
    target: { type: 'sandbox', sandboxId: 'sandbox' },
    proxyUrl: 'https://vault.example.com',
  } as const;
  const binding = await vault.bind({ ...options, delivery: { type: 'e2b' } });
  const grant = await binding.grants.add({
    hosts: ['api.example.com'],
    label: 'source',
    credential: { type: 'source', source: 'example', params: {} },
  });
  const token = (config: typeof binding.config) =>
    config.network?.rules['vault.example.com']?.[0]?.transform.headers['x-mastra-vault-token'];
  const check = (config: typeof binding.config) =>
    vault.check({ token: token(config), request: { method: 'GET', url: new URL('https://api.example.com') } });
  expect(binding.config.env.MASTRA_VAULT_TOKEN).toBeUndefined();
  expect(await check(binding.config)).toMatchObject({ ok: true });
  await check(binding.config);
  expect(calls).toBe(1);
  await binding.grants.refresh({ grantId: grant.id });
  await check(binding.config);
  expect(calls).toBe(2);
  const [old, next] = await Promise.all([binding.renew(), binding.renew()]);
  expect(await check(old)).toMatchObject({ ok: false });
  expect(await check(next)).toMatchObject({ ok: true });
  await binding.revoke();
  expect(await storage.listActiveGrants({ orgId: 'org', ownerKind: 'sandbox', ownerId: binding.id })).toEqual([]);
  const proxy = await vault.bind({ ...options, delivery: { type: 'egressProxy', address: 'vault.example.com:8443' } });
  expect(proxy.config.egressProxy).toMatchObject({ username: proxy.id, password: expect.any(String), tls: true });
  await proxy.revoke();
  const remove = vi.fn(async () => {});
  const daytona = await vault.bind({
    ...options,
    delivery: { type: 'daytona', createSecret: async () => ({ name: 'key', remove }), removeSecret: async () => {} },
  });
  expect(daytona.config.secrets).toEqual({ MASTRA_VAULT_TOKEN: 'key' });
  await daytona.renew();
  expect(remove).toHaveBeenCalledTimes(1);
  await daytona.revoke();
  expect(remove).toHaveBeenCalledTimes(2);
});

async function sandboxVault() {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const vault = new Vault({
    storage,
    signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
    onAudit: () => {},
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
  });
  const options = {
    orgId: 'org',
    userId: 'user',
    target: { type: 'sandbox' as const, sandboxId: 'original' },
    proxyUrl: 'https://vault.example.com',
  };
  return { vault, options };
}

it('keeps the original sandbox and proxy when caller options change', async () => {
  const { vault, options } = await sandboxVault();
  const delivery = { type: 'egressProxy' as const, address: 'vault.example.com:8443' };
  const binding = await vault.bind({ ...options, delivery });
  await binding.grants.add({
    label: 'api',
    hosts: ['api.example.com'],
    credential: { type: 'static', secret: 'private' },
  });
  options.target.sandboxId = 'other';
  delivery.address = 'other.example.com:8443';
  const { egressProxy } = await binding.renew();
  expect.soft(egressProxy?.address).toBe('vault.example.com:8443');
  expect(
    await vault.check({
      token: egressProxy?.password,
      request: { method: 'GET', url: new URL('https://api.example.com') },
    }),
  ).toMatchObject({ ok: true, session: { target: { sandboxId: 'original' } } });
});

it('delivers a committed rotation and retries failed Daytona cleanup on revoke', async () => {
  const { vault, options } = await sandboxVault();
  const secrets = new Map<string, string>();
  let fail = true;
  const binding = await vault.bind({
    ...options,
    delivery: {
      type: 'daytona',
      async createSecret({ sessionId, token }) {
        secrets.set(sessionId, token);
        return {
          name: sessionId,
          async remove() {
            if (fail) {
              fail = false;
              throw new Error('provider unavailable');
            }
            secrets.delete(sessionId);
          },
        };
      },
      async removeSecret({ name }) {
        secrets.delete(name);
      },
    },
  });
  await binding.grants.add({
    label: 'api',
    hosts: ['api.example.com'],
    credential: { type: 'static', secret: 'private' },
  });
  const check = (config: typeof binding.config) =>
    vault.check({
      token: secrets.get(config.secrets!.MASTRA_VAULT_TOKEN!),
      request: { method: 'GET', url: new URL('https://api.example.com') },
    });
  const old = binding.config;
  const next = await binding.renew();
  expect(secrets.size).toBe(2);
  expect(await check(old)).toMatchObject({ status: 401 });
  expect(await check(next)).toMatchObject({ ok: true });
  await binding.revoke();
  expect(secrets.size).toBe(0);
});

it('recovers the current lease without renewing it and fails closed on bad authority', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const broker = () =>
    new Vault({
      storage,
      encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
      signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
      onAudit: () => {},
    });
  const options = {
    orgId: 'org',
    userId: 'user',
    projectId: 'project',
    environmentId: 'prod',
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
    target: { type: 'sandbox', sandboxId: 'sandbox' },
    session: { ttlMs: 60000 },
  } as const;
  const binding = await broker().bind(options);
  const recovery = { ...options, bindingId: binding.id };
  const { sessionId } = (await broker().check({
    token: binding.config.env.MASTRA_VAULT_TOKEN,
    request: { url: new URL('https://vault.example.com'), method: 'GET' },
  })) as unknown as { session: { sessionId: string } };
  const before = await storage.getSession({ sessionId });

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    expect(await broker().recoverBindingToken(recovery)).toEqual(expect.any(String));
    expect((await storage.getSession({ sessionId }))?.expiresAt).toEqual(before?.expiresAt);
    vi.setSystemTime(Date.now() + 60001);
    expect(await broker().recoverBindingToken(recovery)).toBeNull();
  } finally {
    vi.useRealTimers();
  }

  const read = storage.getSession.bind(storage);
  const spy = vi.spyOn(storage, 'getSession').mockImplementation(async input => {
    const session = await read(input);
    return session && { ...session, mac: 'tampered' };
  });
  await expect(broker().recoverBindingToken(recovery)).rejects.toThrow('Invalid Vault session');
  spy.mockRestore();

  await binding.revoke();
  await expect(broker().recoverBindingToken(recovery)).rejects.toThrow();
});
