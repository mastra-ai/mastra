import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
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
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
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

it('keeps one live grant per owner and host, and frees the host once revoked', async () => {
  const { vault, create } = await setup();
  const first = await create({ agentId: 'marlow' }, 'one');
  await expect(create({ agentId: 'marlow' }, 'two')).rejects.toThrow(/already exists/);
  // Other owners are independent.
  await create({ agentId: 'sally' }, 'sally');
  await create({ environmentOwned: true }, 'env');
  await vault.grants.revoke({ ...scope, agentId: 'marlow', grantId: first.id });
  await expect(create({ agentId: 'marlow' }, 'two')).resolves.toMatchObject({ label: 'two' });
});

it('lets only one of two concurrent overlapping creates survive', async () => {
  const { storage, vault, create, check } = await setup();
  // Both creates pass the pre-insert check before either row exists.
  const list = storage.listActiveGrants.bind(storage);
  let waiting: (() => void) | undefined;
  let calls = 0;
  storage.listActiveGrants = async key => {
    if (++calls <= 2) {
      if (waiting) waiting();
      else await new Promise<void>(r => (waiting = r));
    }
    return list(key);
  };
  const results = await Promise.allSettled([
    create({ agentId: 'marlow' }, 'one'),
    create({ agentId: 'marlow' }, 'two'),
  ]);
  expect(calls).toBeGreaterThanOrEqual(4);
  expect(results.filter(r => r.status === 'fulfilled').length).toBeLessThanOrEqual(1);
  const live = await vault.grants.list({ ...scope, agentId: 'marlow' });
  expect(live.length).toBeLessThanOrEqual(1);
  if (live.length) expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true });
  // The host is never left blocked by a withdrawn grant.
  if (!live.length) await expect(create({ agentId: 'marlow' }, 'three')).resolves.toMatchObject({ label: 'three' });
});

it('withdraws its grant when the post-insert lookup fails, so a retry can succeed', async () => {
  const { storage, vault, create } = await setup();
  const list = storage.listActiveGrants.bind(storage);
  let calls = 0;
  storage.listActiveGrants = async key => {
    if (++calls === 2) throw new Error('lookup failed');
    return list(key);
  };
  await expect(create({ agentId: 'marlow' }, 'one')).rejects.toThrow('lookup failed');
  storage.listActiveGrants = list;
  expect(await vault.grants.list({ ...scope, agentId: 'marlow' })).toEqual([]);
  await expect(create({ agentId: 'marlow' }, 'two')).resolves.toMatchObject({ label: 'two' });
});

it('prefers the agent grant over the environment grant regardless of storage order', async () => {
  const { create, check } = await setup();
  await create({ environmentOwned: true }, 'env');
  await create({ agentId: 'marlow' }, 'agent');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true, headers: { authorization: 'agent' } });
  expect(await check({ agentId: 'sally' })).toMatchObject({ ok: true, headers: { authorization: 'env' } });
});

it('refuses rather than guesses when one owner has two grants for a host', async () => {
  const { storage, vault, create, check } = await setup();
  const grant = await create({ agentId: 'marlow' }, 'one');
  // A second live row can only appear by bypassing grants.create (a race or a direct write).
  const [row] = await storage.listActiveGrants({ ...scope, ownerKind: 'agent', ownerId: 'marlow' });
  await storage.insertGrant({ ...row!, id: 'dup' });
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: false, rejection: 'ambiguous_credential' });
  // The copy's MAC is bound to the original id, so only a storage-level write can clear it.
  expect(
    await storage.revokeGrant({
      ...scope,
      ownerKind: 'agent',
      ownerId: 'marlow',
      id: 'dup',
      revokedAt: new Date(),
      expectedMac: row!.mac,
      keyId: row!.keyId,
      mac: row!.mac,
    }),
  ).toBe(true);
  await vault.grants.revoke({ ...scope, agentId: 'marlow', grantId: grant.id });
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: false, rejection: 'no_credential' });
});
