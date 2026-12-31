import { expect, it, vi } from 'vitest';
import type { VaultSession } from '../../../vault/ee/index';
import { InMemoryStore } from '../../mock';
import { InMemoryDB } from '../inmemory-db';
import type { StorageVaultGrant, StorageVaultOwnerKey } from './base';
import { InMemoryVaultStorage } from './inmemory';

async function setup() {
  const store = new InMemoryStore();
  await store.init();
  const vault = await store.getStore('vault');
  if (!vault) throw new Error('Vault storage missing');
  return vault;
}

it('prevents stale binding updates from undoing revocation', async () => {
  const vault = await setup();
  const id = 'binding';
  expect(await vault.compareAndSetBinding({ id, expected: null, value: 'active' })).toBe(true);
  expect(await vault.compareAndSetBinding({ id, expected: 'active', value: 'revoked' })).toBe(true);
  expect(await vault.compareAndSetBinding({ id, expected: 'active', value: 'renewed' })).toBe(false);
  expect(await vault.getBinding({ id })).toBe('revoked');
});

it('preserves session retirement when callers mutate their local copy', async () => {
  const vault = await setup();
  const session: VaultSession = {
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
    sessionId: 'session',
    orgId: 'org',
    active: false,
    expiresAt: new Date(),
    keyId: 'k',
    mac: 'retired',
    inactiveReason: 'destroyed',
  };
  expect(await vault.compareAndSetSession({ session, expectedMac: null })).toBe(true);
  session.active = true;
  expect(await vault.getSession({ sessionId: session.sessionId })).toMatchObject({
    active: false,
    inactiveReason: 'destroyed',
  });
});

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const owner: StorageVaultOwnerKey = { ...scope, ownerId: 'alice', ownerKind: 'user' };
const grant: StorageVaultGrant = {
  ...owner,
  id: 'grant',
  label: 'test',
  hosts: ['example.org'],
  credential: { type: 'source', source: 'test', params: {} },
  createdAt: new Date(),
  keyId: 'k',
  mac: 'initial',
};

const revocation = { id: grant.id, revokedAt: new Date(), expectedMac: grant.mac, keyId: 'new', mac: 'retired' };

it('replaces grant authority only when revocation matches the current MAC', async () => {
  const db = new InMemoryDB();
  const vault = new InMemoryVaultStorage({ db });
  await vault.insertGrant(grant);
  expect(await vault.revokeGrant({ ...owner, ...revocation, expectedMac: 'stale' })).toBe(false);
  expect(await vault.listActiveGrants(owner)).toEqual([grant]);
  expect(await vault.revokeGrant({ ...owner, ...revocation })).toBe(true);
  const { revokedAt, keyId, mac } = revocation;
  expect(db.vaultGrants.get(grant.id)).toEqual({ ...grant, revokedAt, keyId, mac });
});

it('rejects duplicate IDs across organizations and after revocation', async () => {
  const vault = await setup();
  await vault.insertGrant(grant);
  await expect(vault.insertGrant({ ...grant, orgId: 'other' })).rejects.toThrow();
  expect(await vault.listActiveGrants(owner)).toEqual([grant]);
  expect(await vault.revokeGrant({ ...owner, ...revocation })).toBe(true);
  await expect(vault.insertGrant(grant)).rejects.toThrow();
  expect(await vault.listActiveGrants(owner)).toEqual([]);
});

it('isolates lookup and revocation by exact deployment scope and owner', async () => {
  const vault = await setup();
  await vault.insertGrant(grant);
  const others: StorageVaultOwnerKey[] = [
    { ...owner, environmentId: 'dev' },
    { ...owner, projectId: 'other' },
    { orgId: 'org', ownerId: 'alice', ownerKind: 'user' },
    { ...owner, orgId: 'other' },
    { ...owner, ownerKind: 'agent' },
    { ...owner, ownerId: 'bob' },
  ];
  for (const other of others) {
    expect(await vault.listActiveGrants(other)).toEqual([]);
    expect(
      await vault.listActiveGrantsForOwners({ ...other, owners: [{ kind: other.ownerKind, id: other.ownerId }] }),
    ).toEqual([]);
    expect(await vault.revokeGrant({ ...other, ...revocation })).toBe(false);
  }
  await vault.insertGrant({ ...grant, id: 'agent', ownerKind: 'agent' });
  const lookup = {
    ...scope,
    owners: [
      { kind: 'agent', id: 'alice' },
      { kind: 'user', id: 'alice' },
    ],
  } as const;
  expect(await vault.listActiveGrantsForOwners(lookup)).toMatchObject([{ id: 'agent' }, { id: 'grant' }]);
  expect(await vault.revokeGrant({ ...owner, ...revocation })).toBe(true);
  expect(await vault.listActiveGrantsForOwners(lookup)).toMatchObject([{ id: 'agent' }]);
});

it('fences concurrent renewals and prevents resurrection after retirement', async () => {
  const vault = await setup();
  const session: VaultSession = {
    ...scope,
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
    sessionId: 's',
    active: true,
    expiresAt: new Date(Date.now() + 60000),
    keyId: 'k',
    mac: 'initial',
  };
  expect(await vault.compareAndSetSession({ session, expectedMac: null })).toBe(true);
  const renewed = { ...session, expiresAt: new Date(Date.now() + 120000), keyId: 'new', mac: 'renewed' };
  expect(await vault.compareAndSetSession({ session: renewed, expectedMac: session.mac })).toBe(true);
  expect(await vault.compareAndSetSession({ session, expectedMac: session.mac })).toBe(false);
  expect(await vault.getSession({ sessionId: 's' })).toEqual(renewed);
  const retired = { ...renewed, active: false, mac: 'retired' };
  expect(await vault.compareAndSetSession({ session: retired, expectedMac: renewed.mac })).toBe(true);
  for (const expectedMac of [null, renewed.mac, retired.mac]) {
    expect(await vault.compareAndSetSession({ session: renewed, expectedMac })).toBe(false);
  }
  expect(await vault.getSession({ sessionId: 's' })).toEqual(retired);
});

it('refuses invalid deadlines and renewal at the lease deadline', async () => {
  const vault = await setup();
  vi.useFakeTimers();
  try {
    const session: VaultSession = {
      ...scope,
      principal: { userId: 'alice' },
      target: { type: 'sandbox', sandboxId: 'box' },
      sessionId: 's',
      active: true,
      expiresAt: new Date(Date.now() + 60000),
      keyId: 'k',
      mac: 'initial',
    };
    for (const expiresAt of [new Date(NaN), new Date()]) {
      expect(await vault.compareAndSetSession({ session: { ...session, expiresAt }, expectedMac: null })).toBe(false);
    }
    expect(await vault.compareAndSetSession({ session, expectedMac: null })).toBe(true);
    vi.setSystemTime(session.expiresAt);
    expect(
      await vault.compareAndSetSession({
        session: { ...session, expiresAt: new Date(Date.now() + 60000), mac: 'later' },
        expectedMac: session.mac,
      }),
    ).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
