import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { CredentialSource } from './source';
import { Vault, HmacGrantSigner } from './index';
import type { VaultPrincipal } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const approved = { environmentOwned: true as const, approvedAgentIds: ['marlow', 'sally'] };
const request = { method: 'GET', url: new URL('https://api.example.com/user') };

afterEach(() => vi.useRealTimers());

async function setup(onResolve?: () => void) {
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
        resolve: async ({ grant }) => {
          onResolve?.();
          return { headers: { authorization: grant.label } };
        },
      }),
    ],
  });
  type Limits = { approvedAgentIds?: string[]; expiresAt?: Date };
  const create = (
    owner: ({ agentId: string } | { userId: string } | { environmentOwned: true }) & Limits,
    label: string,
  ) => vault.grants.create({ ...scope, ...owner, label, credential: { type: 'source', source: 'src' } });
  const check = async (principal: VaultPrincipal, s = scope) => {
    const token = await vault.startSession({ ...s, principal, target: { type: 'server', serverId: 'api' } });
    return vault.check({ token, request });
  };
  return { storage, vault, create, check };
}

it('lets only approved agents in the environment use an environment grant', async () => {
  const { create, check } = await setup();
  await create(approved, 'env');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true, headers: { authorization: 'env' } });
  expect(await check({ agentId: 'sally', userId: 'alice' })).toMatchObject({ ok: true });
  expect(await check({ userId: 'alice' })).toMatchObject({ ok: false, rejection: 'no_credential' });
  expect(await check({ agentId: 'intruder' })).toMatchObject({ ok: false, rejection: 'no_credential' });
  expect(await check({ agentId: 'marlow' }, { ...scope, environmentId: 'staging' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'marlow' }, { ...scope, projectId: 'other' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'marlow' }, { ...scope, orgId: 'other' })).toMatchObject({ ok: false });
});

it("prefers the agent's own grant over the environment default", async () => {
  const { create, check } = await setup();
  await create(approved, 'env');
  await create({ agentId: 'marlow' }, 'marlow');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ headers: { authorization: 'marlow' } });
  expect(await check({ agentId: 'sally' })).toMatchObject({ headers: { authorization: 'env' } });
});

it('lists and revokes environment grants only through the environment owner', async () => {
  const { vault, create, check } = await setup();
  const env = await create(approved, 'env');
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
  const env = await create(approved, 'env');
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
  await create(approved, 'env');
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
  await create(approved, 'env');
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

it.each([undefined, []])('lets no agent use an environment grant with approvedAgentIds %j', async approvedAgentIds => {
  const { create, check } = await setup();
  await create({ environmentOwned: true, approvedAgentIds }, 'env');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('stops an environment grant at its end date, including through a sandbox, and frees the host', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { vault, create, check } = await setup();
  const expiresAt = new Date(Date.now() + 60_000);
  const env = await create({ ...approved, expiresAt }, 'env');
  const bind = (agentId: string) =>
    vault.bind({
      ...scope,
      agentId,
      proxyUrl: 'https://vault.example.com',
      delivery: { type: 'remote' },
      target: { type: 'sandbox', sandboxId: 'sb' },
    });
  const link = { label: 'link', credential: { type: 'parent' as const, grantId: env.id } };
  const binding = await bind('marlow');
  await binding.grants.add(link);
  await expect((await bind('intruder')).grants.add(link)).rejects.toThrow('not usable by this binding');
  const token = binding.config.env.MASTRA_VAULT_TOKEN;

  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true, expiresAt });
  expect(await vault.check({ token, request })).toMatchObject({ ok: true, expiresAt });
  vi.setSystemTime(expiresAt);
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: false, rejection: 'no_credential' });
  expect(await vault.check({ token, request })).toMatchObject({ ok: false, rejection: 'no_credential' });

  await create(approved, 'next');
  expect(await check({ agentId: 'marlow' })).toMatchObject({ ok: true, headers: { authorization: 'next' } });
});

it('does not send a credential whose grant reaches its end date while it is being resolved', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  using upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
  const expiresAt = new Date(Date.now() + 60_000);
  let resolves = 0;
  let expireOn = Infinity;
  const { vault, create } = await setup(() => {
    if (++resolves === expireOn) vi.setSystemTime(expiresAt);
  });
  await create({ ...approved, expiresAt }, 'env');
  const token = await vault.startSession({
    ...scope,
    principal: { agentId: 'marlow' },
    target: { type: 'server', serverId: 'api' },
  });
  const send = () => vault.fetch({ token, request: new Request(request.url) });

  expect((await send()).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(1);

  // The last resolve before dispatch: every authorization check has already passed.
  expireOn = resolves * 2;
  expect((await send()).status).toBe(403);
  expect(resolves).toBe(expireOn);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('rejects limits it cannot enforce', async () => {
  const { create } = await setup();
  const future = new Date(Date.now() + 60_000);
  await expect(create({ agentId: 'marlow', expiresAt: future }, 'x')).rejects.toThrow('Only environment-owned');
  await expect(create({ userId: 'alice', approvedAgentIds: ['marlow'] }, 'x')).rejects.toThrow(
    'Only environment-owned',
  );
  await expect(create({ environmentOwned: true, approvedAgentIds: [''] }, 'x')).rejects.toThrow('non-empty strings');
  await expect(create({ ...approved, expiresAt: new Date(0) }, 'x')).rejects.toThrow('future Date');
  await expect(create({ ...approved, expiresAt: new Date(NaN) }, 'x')).rejects.toThrow('future Date');
});

it('refuses a grant whose approved agents were edited in storage', async () => {
  const { storage, create, check } = await setup();
  await create(approved, 'env');
  const list = storage.listActiveGrantsForOwners.bind(storage);
  storage.listActiveGrantsForOwners = async input =>
    (await list(input)).map(g => ({ ...g, approvedAgentIds: ['intruder'] }));
  expect(await check({ agentId: 'intruder' })).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('refuses to create a limited grant when an older storage package drops the limits', async () => {
  const { storage, create } = await setup();
  const insert = storage.insertGrant.bind(storage);
  storage.insertGrant = async ({ approvedAgentIds: _agents, expiresAt: _end, ...old }) => insert(old);
  await expect(create(approved, 'env')).rejects.toThrow('upgrade the storage package');
  expect(await storage.listActiveGrants({ ...scope, ownerKind: 'environment', ownerId: 'prod' })).toEqual([]);
});
