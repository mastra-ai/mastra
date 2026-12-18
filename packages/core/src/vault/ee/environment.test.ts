import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { CredentialSource } from './source';
import { Vault, HmacGrantSigner } from './index';
import type { VaultPrincipal } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const request = { method: 'GET', url: new URL('https://api.example.com/user') };

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  const vault = new Vault({
    storage,
    allowedHosts: ['api.example.com'],
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    onAudit: () => {},
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'src',
        hosts: ['api.example.com'],
        authorize: async () => true,
        resolve: async ({ grant }) => ({ headers: { authorization: grant.label } }),
      }),
    ],
  });
  const create = (owner: { agentId: string } | { userId: string } | { environmentOwned: true }, label: string) =>
    vault.grants.create({ ...scope, ...owner, label, credential: { type: 'source', source: 'src' } });
  const check = async (principal: VaultPrincipal, s = scope) => {
    const token = await vault.startSession({ ...s, principal, target: { type: 'server', serverId: 'api' } });
    return vault.check({ token, request });
  };
  return { storage, vault, create, check };
}

it('lets every agent in the environment use an environment grant, and no one else', async () => {
  const { create, check } = await setup();
  await create({ environmentOwned: true }, 'env');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true, headers: { authorization: 'env' } });
  expect(await check({ agentId: 'sally', userId: 'alice' })).toMatchObject({ ok: true });
  expect(await check({ userId: 'alice' })).toMatchObject({ ok: false, rejection: 'no_credential' });
  expect(await check({ agentId: 'marlow' }, { ...scope, environmentId: 'staging' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'marlow' }, { ...scope, projectId: 'other' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'marlow' }, { ...scope, orgId: 'other' })).toMatchObject({ ok: false });
});

it("prefers the agent's own grant over the environment default", async () => {
  const { create, check } = await setup();
  await create({ environmentOwned: true }, 'env');
  await create({ agentId: 'marlow' }, 'marlow');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ headers: { authorization: 'marlow' } });
  expect(await check({ agentId: 'sally' })).toMatchObject({ headers: { authorization: 'env' } });
});

it('lists and revokes environment grants only through the environment owner', async () => {
  const { vault, create, check } = await setup();
  const env = await create({ environmentOwned: true }, 'env');
  expect(env.owner).toEqual({ kind: 'environment', id: 'prod' });
  expect(await vault.grants.list({ ...scope, environmentOwned: true })).toMatchObject([{ id: env.id }]);
  expect(await vault.grants.revoke({ ...scope, agentId: 'marlow', grantId: env.id })).toBe(false);
  expect(await vault.grants.revoke({ ...scope, environmentOwned: true, grantId: env.id })).toBe(true);
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: false });
});

it('rejects malformed environment owners', async () => {
  const { vault } = await setup();
  const base = { ...scope, label: 'x', credential: { type: 'source' as const, source: 'src' } };
  await expect(
    vault.grants.create({ ...base, environmentId: undefined, environmentOwned: true } as never),
  ).rejects.toThrow('needs an environmentId');
  await expect(vault.grants.create({ ...base, environmentOwned: true, agentId: 'a' } as never)).rejects.toThrow(
    'one owner',
  );
  await expect(vault.grants.create({ ...base, environmentOwned: true, delegateAgentId: 'a' } as never)).rejects.toThrow(
    'Only user-owned',
  );
});

it('lets a sandbox binding link an environment grant for its agent and fails closed after revoke', async () => {
  const { vault, create } = await setup();
  const env = await create({ environmentOwned: true }, 'env');
  const binding = await vault.bind({
    ...scope,
    agentId: 'marlow',
    proxyUrl: 'https://vault.example.com',
    delivery: { type: 'remote' },
    target: { type: 'sandbox', sandboxId: 'sb' },
  });
  await binding.grants.add({ label: 'link', credential: { type: 'parent', grantId: env.id } });
  const token = binding.config.env.MASTRA_VAULT_TOKEN;
  expect(await vault.check({ token, request })).toMatchObject({ ok: true, headers: { authorization: 'env' } });
  await vault.grants.revoke({ ...scope, environmentOwned: true, grantId: env.id });
  expect(await vault.check({ token, request })).toMatchObject({ ok: false });
});
