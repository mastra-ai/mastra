import { expect, it } from 'vitest';
import { InMemoryStore } from '../../mock';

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
  const session = { sessionId: 'session', orgId: 'org', active: false, inactiveReason: 'destroyed' };
  await vault.saveSession(session);
  session.active = true;
  expect(await vault.getSession(session.sessionId)).toMatchObject({ active: false, inactiveReason: 'destroyed' });
});

it('isolates grant visibility and revocation by organization and owner', async () => {
  const vault = await setup();
  const owner = { orgId: 'org', ownerId: 'alice', ownerKind: 'user' };
  const id = 'grant';
  await vault.insertGrant({
    ...owner,
    id,
    label: 'test',
    hosts: ['example.org'],
    credential: { type: 'source', source: 'test', params: {} },
    createdAt: new Date(),
  });
  const revokedAt = new Date();
  for (const other of [
    { ...owner, orgId: 'other' },
    { ...owner, ownerKind: 'agent' },
    { ...owner, ownerId: 'bob' },
  ]) {
    expect(await vault.listActiveGrants(other)).toEqual([]);
    expect(await vault.revokeGrant({ ...other, id, revokedAt })).toBe(false);
  }
  const lookup = { orgId: owner.orgId, owners: [{ kind: owner.ownerKind, id: owner.ownerId }] };
  expect(await vault.listActiveGrantsForOwners(lookup)).toMatchObject([{ id }]);
  expect(await vault.revokeGrant({ ...owner, id, revokedAt })).toBe(true);
  expect(await vault.listActiveGrantsForOwners(lookup)).toEqual([]);
});
