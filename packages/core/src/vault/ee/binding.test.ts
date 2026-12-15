import { expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { VaultEngine, StorageVaultStore, HmacGrantSigner } from './index';

it.each([
  { type: 'server', serverId: 'server' },
  { type: 'sandbox', sandboxId: 'sandbox' },
] as const)('fences stale $type tokens across broker recovery', async target => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  const broker = () =>
    new VaultEngine({
      store: new StorageVaultStore({ storage, encryptionKey: 'e'.repeat(32) }),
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
  const restored = await broker().getBinding(recovery);
  const token = (await restored.renew()).env.MASTRA_VAULT_TOKEN;
  expect(await check(old)).toMatchObject({ ok: false });
  expect(await check(token)).toMatchObject({ ok: true });
  await restored.taint({ reason: 'ended' });
  expect(await check(token)).toMatchObject({ ok: false });
  await expect(binding.renew()).rejects.toThrow('revoked');
});

it('keeps opted-in sandbox sessions live across pause but checks policy and retirement', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = await db.getStore('vault');
  if (!storage) throw new Error('missing vault');
  let allowed = true;
  const broker = () =>
    new VaultEngine({
      store: new StorageVaultStore({ storage, encryptionKey: 'e'.repeat(32) }),
      signer: new HmacGrantSigner([{ id: 'key', secret: 'k'.repeat(32) }]),
      authorization: {
        async authorize({ bindingId, target, scope }) {
          if (!allowed || !bindingId) return { ok: false, reason: 'disconnected' };
          return {
            ok: true,
            grant: {
              ...scope,
              owner: { kind: target.type, id: bindingId },
              hosts: ['api.example.com'],
              id: 'grant',
              label: 'example',
              createdAt: new Date(),
              credential: { type: 'source', source: 'example', params: {} },
            },
          };
        },
      },
      sources: [
        {
          id: 'example',
          async resolve() {
            return { headers: { authorization: 'private' } };
          },
        },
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
  const durable = { ...options, session: { lifetime: 'binding' } } as const;
  const vault = broker();
  const binding = await vault.bind(durable);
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
    allowed = false;
    expect(await check(token)).toMatchObject({ status: 403 });
    allowed = true;
    await expect(resumed.getBinding({ ...options, bindingId: binding.id })).rejects.toThrow('unavailable');
    const restored = await resumed.getBinding({ ...durable, bindingId: binding.id });
    const next = (await restored.renew()).env.MASTRA_VAULT_TOKEN;
    expect(await check(token)).toMatchObject({ status: 401 });
    expect(await check(next)).toMatchObject({ ok: true });
    await restored.revoke();
    expect(await check(next)).toMatchObject({ status: 401 });
  } finally {
    vi.useRealTimers();
  }
});
