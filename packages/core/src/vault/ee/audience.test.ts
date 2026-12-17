import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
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
    sources: [{ id: 'src', resolve: async ({ grant }) => ({ headers: { authorization: grant.label } }) }],
  });
  const grant = (owner: { userId: string } | { agentId: string }, label: string, audience?: { agentIds: string[] }) =>
    vault.grants.create({
      ...scope,
      ...owner,
      label,
      hosts: ['api.example.com'],
      credential: { type: 'source', source: 'src' },
      audience,
    });
  const check = async (principal: VaultPrincipal, s = scope) => {
    const token = await vault.startSession({ ...s, principal, target: { type: 'server', serverId: 'api' } });
    return vault.check({ token, request });
  };
  return { storage, vault, grant, check };
}

it('keeps user grants without an audience away from every agent', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice');
  expect(await check({ userId: 'alice' })).toMatchObject({ ok: true, headers: { authorization: 'alice' } });
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({
    ok: false,
    rejection: 'no_credential',
  });
  expect(await check({ agentId: 'reviewer' })).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('lets listed agents use a user grant only while acting for that user', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice', { agentIds: ['reviewer'] });
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({ ok: true });
  expect(await check({ userId: 'alice', agentId: 'deployer' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'bob', agentId: 'reviewer' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'reviewer' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'alice', agentId: 'reviewer' }, { ...scope, orgId: 'other' })).toMatchObject({
    ok: false,
  });
});

it('gives agent-owned grants to that agent only, and prefers them over user grants', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice', { agentIds: ['bot'] });
  await grant({ agentId: 'bot' }, 'bot');
  expect(await check({ agentId: 'bot' })).toMatchObject({ ok: true, headers: { authorization: 'bot' } });
  expect(await check({ userId: 'alice', agentId: 'bot' })).toMatchObject({
    ok: true,
    headers: { authorization: 'bot' },
  });
  expect(await check({ agentId: 'other' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'bot' })).toMatchObject({ ok: false });
});

it('rejects grants whose audience was added or widened in storage', async () => {
  const { storage, grant, check } = await setup();
  const created = await grant({ userId: 'alice' }, 'alice');
  const [row] = await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' });
  await storage.dangerouslyClearAll();
  await storage.insertGrant({ ...row!, id: created.id, audience: { agentIds: ['attacker'] } });
  expect(await check({ userId: 'alice', agentId: 'attacker' })).toMatchObject({
    ok: false,
    rejection: 'no_credential',
  });
});

it('validates owners and audiences at creation', async () => {
  const { vault, grant } = await setup();
  const base = {
    ...scope,
    label: 'x',
    hosts: ['api.example.com'],
    credential: { type: 'source' as const, source: 'src' },
  };
  await expect(grant({ agentId: 'bot' }, 'x', { agentIds: ['a'] })).rejects.toThrow('user-owned');
  await expect(grant({ userId: 'alice' }, 'x', { agentIds: [] })).rejects.toThrow('agent IDs');
  await expect(grant({ userId: 'alice' }, 'x', { agentIds: ['a', 'a'] })).rejects.toThrow('agent IDs');
  await expect(grant({ userId: 'alice' }, 'x', { agentIds: [''] })).rejects.toThrow('agent IDs');
  await expect(
    grant({ userId: 'alice' }, 'x', { agentIds: ['a'], onBehalfOfOwner: false } as { agentIds: string[] }),
  ).rejects.toThrow('audience');
  await expect(vault.grants.create({ ...base, userId: 'a', agentId: 'b' } as never)).rejects.toThrow('one owner');
  await expect(vault.grants.create(base as never)).rejects.toThrow('userId or agentId');
});

it('applies owner and audience rules to grants approved by external authorization', async () => {
  const db = new InMemoryStore();
  await db.init();
  let owner = { kind: 'agent' as const, id: 'other-bot' };
  let audience: { agentIds: string[] } | undefined;
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    allowedHosts: ['api.example.com'],
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    sources: [{ id: 'src', resolve: async () => ({ headers: { authorization: 'token' } }) }],
    authorization: {
      authorize: async () => ({
        ok: true,
        grant: {
          ...scope,
          id: 'g',
          label: 'g',
          owner,
          audience,
          hosts: ['api.example.com'],
          createdAt: new Date(),
          credential: { type: 'source', source: 'src', params: {} },
        },
      }),
    },
  });
  const check = async (principal: VaultPrincipal) =>
    vault.check({
      token: await vault.startSession({ ...scope, principal, target: { type: 'server', serverId: 'api' } }),
      request,
    });
  expect(await check({ agentId: 'bot' })).toMatchObject({ ok: false, rejection: 'policy_denied' });
  owner = { kind: 'agent', id: 'bot' };
  expect(await check({ agentId: 'bot' })).toMatchObject({ ok: true });
  owner = { kind: 'user', id: 'alice' } as never;
  expect(await check({ userId: 'alice', agentId: 'bot' })).toMatchObject({ ok: false, rejection: 'policy_denied' });
  audience = { agentIds: ['bot'] };
  expect(await check({ userId: 'alice', agentId: 'bot' })).toMatchObject({ ok: true });
});

it('lists and revokes agent-owned grants by agent', async () => {
  const { vault, grant, check } = await setup();
  const g = await grant({ agentId: 'bot' }, 'bot');
  expect(await vault.grants.list({ ...scope, agentId: 'bot' })).toHaveLength(1);
  expect(await vault.grants.list({ ...scope, userId: 'bot' })).toHaveLength(0);
  expect(await vault.grants.revoke({ ...scope, userId: 'bot', grantId: g.id })).toBe(false);
  expect(await vault.grants.revoke({ ...scope, agentId: 'bot', grantId: g.id })).toBe(true);
  expect(await check({ agentId: 'bot' })).toMatchObject({ ok: false });
});
