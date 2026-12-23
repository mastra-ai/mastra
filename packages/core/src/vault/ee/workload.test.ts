import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { Vault, HmacGrantSigner } from './index';
import type { VaultPrincipal } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const request = { method: 'GET', url: new URL('https://api.linear.app/graphql') };
const importer = { workloadId: 'importer:linear-docs' };

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const vault = new Vault({
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    storage: (await db.getStore('vault'))!,
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    onAudit: () => {},
  });
  type Owner = { workloadId: string } | { agentId: string } | { userId: string } | { environmentOwned: true };
  const create = (owner: Owner, secret: string) =>
    vault.grants.create({
      ...scope,
      ...owner,
      label: secret,
      hosts: ['api.linear.app'],
      credential: { type: 'static', secret },
    });
  const check = async (principal: VaultPrincipal, s = scope) => {
    const token = await vault.startSession({ ...s, principal, target: { type: 'server', serverId: 'api' } });
    return vault.check({ token, request });
  };
  const bind = (principal: VaultPrincipal, bindingId?: string) => {
    const options = {
      ...scope,
      ...principal,
      proxyUrl: 'https://vault.example.com',
      delivery: { type: 'remote' as const },
      target: { type: 'sandbox' as const, sandboxId: 'sb' },
    };
    return bindingId ? vault.getBinding({ ...options, bindingId }) : vault.bind(options);
  };
  return { vault, create, check, bind };
}

it('lets an importer use its own grant until it is revoked', async () => {
  const { vault, create, check } = await setup();
  const grant = await create(importer, 'importer-token');
  expect(grant.owner).toEqual({ kind: 'workload', id: 'importer:linear-docs' });
  expect(await check(importer)).toMatchObject({ ok: true, headers: { authorization: 'importer-token' } });
  expect(await vault.grants.list({ ...scope, ...importer })).toMatchObject([{ id: grant.id }]);
  expect(await vault.grants.revoke({ ...scope, ...importer, grantId: grant.id })).toBe(true);
  expect(await check(importer)).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('keeps an importer grant from other importers, agents, users and scopes', async () => {
  const { create, check } = await setup();
  await create(importer, 'importer-token');
  const id = importer.workloadId;
  for (const principal of [{ workloadId: 'importer:other' }, { agentId: id }, { userId: id }])
    expect(await check(principal)).toMatchObject({ ok: false, rejection: 'no_credential' });
  for (const other of [{ orgId: 'x' }, { projectId: 'x' }, { environmentId: 'x' }])
    expect(await check(importer, { ...scope, ...other })).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('gives an importer no environment, agent or user grants', async () => {
  const { create, check, bind } = await setup();
  const id = importer.workloadId;
  const binding = await bind(importer);
  for (const owner of [{ environmentOwned: true as const }, { agentId: id }, { userId: id }]) {
    const grant = await create(owner, 'not-yours');
    expect(await check(importer)).toMatchObject({ ok: false, rejection: 'no_credential' });
    await expect(
      binding.grants.add({ label: 'link', credential: { type: 'parent', grantId: grant.id } }),
    ).rejects.toThrow('not usable');
  }
});

it('refuses a workload that also claims to be a user or agent', async () => {
  const { create, check, bind } = await setup();
  for (const extra of [{ agentId: 'marlow' }, { userId: 'alice' }]) {
    const mixed = { ...importer, ...extra } as never;
    await expect(check(mixed)).rejects.toThrow('cannot act as');
    await expect(bind(mixed)).rejects.toThrow('cannot act as');
    await expect(create(mixed, 'x')).rejects.toThrow('one owner');
  }
  await expect(check({ workloadId: '' })).rejects.toThrow('non-empty');
});

it('lets an importer sandbox borrow its grant, and only that importer can reopen it', async () => {
  const { vault, create, bind } = await setup();
  const grant = await create(importer, 'importer-token');
  const binding = await bind(importer);
  await binding.grants.add({ label: 'link', credential: { type: 'parent', grantId: grant.id } });
  await expect(bind({ workloadId: 'importer:other' }, binding.id)).rejects.toThrow('unavailable');
  const reopened = await bind(importer, binding.id);
  const token = (await reopened.renew()).env.MASTRA_VAULT_TOKEN;
  expect(await vault.check({ token, request })).toMatchObject({
    ok: true,
    headers: { authorization: 'importer-token' },
  });
  await vault.grants.revoke({ ...scope, ...importer, grantId: grant.id });
  expect(await vault.check({ token, request })).toMatchObject({ ok: false, rejection: 'no_credential' });
});
