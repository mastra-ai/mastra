import { expect, it } from 'vitest';
import type { VaultSession } from '../../../vault/ee/index';
import { InMemoryStore } from '../../mock';
import type { StorageVaultGrant, StorageVaultOwnerKey } from './base';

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
    inactiveReason: 'destroyed',
  };
  await vault.saveSession(session);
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
};

it('rejects duplicate IDs across organizations and after revocation', async () => {
  const vault = await setup();
  await vault.insertGrant(grant);
  await expect(vault.insertGrant({ ...grant, orgId: 'other' })).rejects.toThrow();
  expect(await vault.listActiveGrants(owner)).toEqual([grant]);
  expect(await vault.revokeGrant({ ...owner, id: grant.id, revokedAt: new Date() })).toBe(true);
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
    expect(await vault.revokeGrant({ ...other, id: grant.id, revokedAt: new Date() })).toBe(false);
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
  expect(await vault.revokeGrant({ ...owner, id: grant.id, revokedAt: new Date() })).toBe(true);
  expect(await vault.listActiveGrantsForOwners(lookup)).toMatchObject([{ id: 'agent' }]);
});
