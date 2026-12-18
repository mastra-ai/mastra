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
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'src',
        hosts: ['example.com', '*.example.com'],
        authorize: async () => true,
        resolve: async ({ grant }) => ({ headers: { authorization: grant.label } }),
      }),
    ],
  });
  const grant = (owner: { userId: string } | { agentId: string }, label: string, delegateAgentId?: string) =>
    vault.grants.create({
      ...scope,
      ...owner,
      label,
      hosts: ['api.example.com'],
      credential: { type: 'source', source: 'src' },
      delegateAgentId,
    });
  const check = async (principal: VaultPrincipal, s = scope) => {
    const token = await vault.startSession({ ...s, principal, target: { type: 'server', serverId: 'api' } });
    return vault.check({ token, request });
  };
  return { storage, vault, grant, check };
}

it('keeps user grants without a delegate away from every agent', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice');
  expect(await check({ userId: 'alice' })).toMatchObject({ ok: true, headers: { authorization: 'alice' } });
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({
    ok: false,
    rejection: 'no_credential',
  });
  expect(await check({ agentId: 'reviewer' })).toMatchObject({ ok: false, rejection: 'no_credential' });
});

it('lets the delegate agent use a user grant only while acting for that user', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice', 'reviewer');
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({ ok: true });
  expect(await check({ userId: 'alice', agentId: 'deployer' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'bob', agentId: 'reviewer' })).toMatchObject({ ok: false });
  expect(await check({ agentId: 'reviewer' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'alice', agentId: 'reviewer' }, { ...scope, orgId: 'other' })).toMatchObject({
    ok: false,
  });
});

it('gives each delegate agent its own grant, revocable without affecting the others', async () => {
  const { vault, grant, check } = await setup();
  const reviewer = await grant({ userId: 'alice' }, 'for-reviewer', 'reviewer');
  await grant({ userId: 'alice' }, 'for-deployer', 'deployer');
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({
    ok: true,
    headers: { authorization: 'for-reviewer' },
  });
  expect(await vault.grants.revoke({ ...scope, userId: 'alice', grantId: reviewer.id })).toBe(true);
  expect(await check({ userId: 'alice', agentId: 'reviewer' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'alice', agentId: 'deployer' })).toMatchObject({
    ok: true,
    headers: { authorization: 'for-deployer' },
  });
});

it('gives agent-owned grants to that agent only, and prefers them over user grants', async () => {
  const { grant, check } = await setup();
  await grant({ userId: 'alice' }, 'alice', 'bot');
  await grant({ agentId: 'bot' }, 'bot');
  expect(await check({ agentId: 'bot' })).toMatchObject({ ok: true, headers: { authorization: 'bot' } });
  expect(await check({ userId: 'alice', agentId: 'bot' })).toMatchObject({
    ok: true,
    headers: { authorization: 'bot' },
  });
  expect(await check({ agentId: 'other' })).toMatchObject({ ok: false });
  expect(await check({ userId: 'bot' })).toMatchObject({ ok: false });
});

it('rejects grants whose delegate was added or changed in storage', async () => {
  const { storage, grant, check } = await setup();
  const created = await grant({ userId: 'alice' }, 'alice');
  const [row] = await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' });
  await storage.dangerouslyClearAll();
  await storage.insertGrant({ ...row!, id: created.id, delegateAgentId: 'attacker' });
  expect(await check({ userId: 'alice', agentId: 'attacker' })).toMatchObject({
    ok: false,
    rejection: 'no_credential',
  });
});

it('validates owners and delegates at creation', async () => {
  const { vault, grant } = await setup();
  const base = {
    ...scope,
    label: 'x',
    hosts: ['api.example.com'],
    credential: { type: 'source' as const, source: 'src' },
  };
  await expect(grant({ agentId: 'bot' }, 'x', 'a')).rejects.toThrow('user-owned');
  await expect(grant({ userId: 'alice' }, 'x', '')).rejects.toThrow('non-empty');
  await expect(grant({ userId: 'alice' }, 'x', ['a', 'b'] as never)).rejects.toThrow('non-empty');
  await expect(vault.grants.create({ ...base, userId: 'a', agentId: 'b' } as never)).rejects.toThrow('one owner');
  await expect(vault.grants.create(base as never)).rejects.toThrow('userId or agentId');
});

it('applies owner and delegate rules to grants approved by external authorization', async () => {
  const db = new InMemoryStore();
  await db.init();
  let owner = { kind: 'agent' as const, id: 'other-bot' };
  let delegateAgentId: string | undefined;
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    allowedHosts: ['api.example.com'],
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    sources: [
      new CredentialSource({
        runtimes: { server: {}, sandbox: { placeholder: 'vault' } },
        id: 'src',
        hosts: ['example.com', '*.example.com'],
        authorize: async () => true,
        resolve: async () => ({ headers: { authorization: 'token' } }),
      }),
    ],
    authorization: {
      authorize: async () => ({
        ok: true,
        grant: {
          ...scope,
          id: 'g',
          label: 'g',
          owner,
          delegateAgentId,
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
  delegateAgentId = 'bot';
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
