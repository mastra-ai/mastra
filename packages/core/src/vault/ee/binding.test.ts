import { expect, it } from 'vitest';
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
