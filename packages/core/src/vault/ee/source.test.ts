import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { CredentialSource, HmacGrantSigner, Vault } from './index';
import type { CredentialSourceAuthorization, CredentialSourceConfig } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const signer = new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]);

afterEach(() => vi.useRealTimers());

async function setup(source: Partial<CredentialSourceConfig> = {}) {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  const seen: CredentialSourceAuthorization[] = [];
  let calls = 0;
  const src = new CredentialSource({
    runtimes: { server: {} },
    params: z.object({ connectionId: z.string() }),
    id: 'connect',
    hosts: ['api.github.com', '*.githubusercontent.com'],
    authorize: async input => {
      seen.push(input);
      return input.params.connectionId === `conn-${input.owner.id}`;
    },
    resolve: async () => ({
      headers: { authorization: `token-${++calls}` },
      expiresAt: new Date(Date.now() + 3_600_000),
    }),
    ...source,
  });
  const open = (sources = [src]) =>
    new Vault({
      encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
      storage,
      signer,
      sources,
    });
  const vault = open();
  const create = (hosts?: string[], userId = 'alice', connectionId = `conn-${userId}`) =>
    vault.grants.create({
      ...scope,
      userId,
      label: 'github',
      hosts,
      credential: { type: 'source', source: 'connect', params: { connectionId } },
    });
  const session = (v: Vault, userId = 'alice') =>
    v.startSession({ ...scope, principal: { userId }, target: { type: 'server', serverId: 'api' } });
  const check = async (v: Vault, url: string, token?: string) =>
    v.check({ token: token ?? (await session(v)), request: { method: 'GET', url: new URL(url) } });
  return { storage, vault, open, create, check, session, seen, calls: () => calls };
}

it('defaults source grants to the source hosts and lets grants only narrow them', async () => {
  const create = async (hosts?: string[]) => (await setup()).create(hosts);
  expect((await create()).hosts).toEqual(['api.github.com', '*.githubusercontent.com']);
  expect((await create(['api.github.com'])).hosts).toEqual(['api.github.com']);
  expect((await create(['*.raw.githubusercontent.com'])).hosts).toEqual(['*.raw.githubusercontent.com']);
  expect((await create(['raw.githubusercontent.com'])).hosts).toEqual(['raw.githubusercontent.com']);

  for (const hosts of [
    ['evil.com'],
    ['api.github.com', 'evil.com'],
    ['*.github.com'],
    ['*.api.github.com'],
    ['githubusercontent.com'],
    ['*.com'],
    ['*'],
    [],
  ])
    await expect(create(hosts), JSON.stringify(hosts)).rejects.toThrow(/Hosts not allowed|non-empty/);
});

it('refuses the grant unless the source confirms the owner controls the credential', async () => {
  const { create, storage, seen } = await setup();
  await expect(create(undefined, 'mallory', 'conn-alice')).rejects.toThrow(/refused/);
  expect(seen.at(-1)).toEqual({
    scope,
    owner: { kind: 'user', id: 'mallory' },
    params: { connectionId: 'conn-alice' },
  });
  expect(await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'mallory' })).toEqual([]);

  for (const authorize of [
    async () => 'yes',
    async () => 1,
    async () => undefined,
    async () => Promise.reject(new Error('down')),
  ]) {
    const { create: c } = await setup({ authorize: authorize as never });
    await expect(c()).rejects.toThrow(/refused/);
  }
});

it('refuses grants for unknown sources or sources without hosts', async () => {
  const { vault } = await setup();
  await expect(
    vault.grants.create({ ...scope, userId: 'alice', label: 'x', credential: { type: 'source', source: 'nope' } }),
  ).rejects.toThrow(/Unknown/);
  await expect(setup({ hosts: [] })).rejects.toThrow(/declares no hosts/);
});

it('still requires explicit hosts on static grants', async () => {
  const db = new InMemoryStore();
  await db.init();
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    signer,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'k'.repeat(32) }] }),
  });
  await expect(
    vault.grants.create({ ...scope, userId: 'alice', label: 'x', credential: { type: 'static', secret: 's' } }),
  ).rejects.toThrow(/require hosts/);
});

it('refuses requests outside the current source hosts even when a stored grant lists them', async () => {
  const { create, open, check } = await setup();
  await create();
  const narrowed = open([
    new CredentialSource({
      runtimes: { server: {} },
      id: 'connect',
      hosts: ['api.github.com'],
      authorize: async () => true,
      resolve: async () => ({ headers: { authorization: 't' } }),
    }),
  ]);
  expect(await check(narrowed, 'https://api.github.com/user')).toMatchObject({ ok: true });
  expect(await check(narrowed, 'https://raw.githubusercontent.com/a')).toMatchObject({
    ok: false,
    rejection: 'host_not_allowed',
  });
});

it('asks the source again after at most 60 seconds even for long-lived credentials', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { create, vault, check, session, calls } = await setup();
  await create();
  const token = await session(vault);
  await check(vault, 'https://api.github.com/user', token);
  await check(vault, 'https://api.github.com/user', token);
  expect(calls()).toBe(1);
  vi.setSystemTime(Date.now() + 60_001);
  expect(await check(vault, 'https://api.github.com/user', token)).toMatchObject({ ok: true });
  expect(calls()).toBe(2);
});

it('re-checks the grant on cache hits so revocation takes effect immediately', async () => {
  const { create, vault, check, session } = await setup();
  const grant = await create();
  const token = await session(vault);
  expect(await check(vault, 'https://api.github.com/user', token)).toMatchObject({ ok: true });
  await vault.grants.revoke({ ...scope, userId: 'alice', grantId: grant.id });
  expect(await check(vault, 'https://api.github.com/user', token)).toMatchObject({
    ok: false,
    rejection: 'no_credential',
  });
});

it('reports when the source said its headers expire, fresh or cached', async () => {
  const expiresAt = new Date(Date.now() + 3_600_000);
  let resolved = 0;
  const { create, vault, check, session } = await setup({
    resolve: async () => ({ headers: { authorization: `token-${++resolved}` }, expiresAt }),
  });
  await create();
  const token = await session(vault);
  for (let i = 0; i < 2; i++) {
    const decision = await check(vault, 'https://api.github.com/user', token);
    expect(decision.ok && decision.expiresAt?.getTime()).toBe(expiresAt.getTime());
  }
  expect(resolved).toBe(1);
});
