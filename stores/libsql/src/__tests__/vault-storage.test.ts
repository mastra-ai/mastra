import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LibSQLStore } from '../storage';

it('preserves retired sessions, grant isolation and binding fences across LibSQL restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-libsql-'));
  const stores: LibSQLStore[] = [];
  async function open(id: string) {
    const store = new LibSQLStore({ id, url: `file:${join(dir, 'vault.db')}` });
    stores.push(store);
    await store.init();
    const vault = await store.getStore('vault');
    if (!vault) throw new Error('Vault storage missing');
    return vault;
  }
  try {
    const first = await open('writer');
    const session = { sessionId: 'run', orgId: 'org', active: true };
    await first.saveSession(session);
    const retired = { ...session, active: false, inactiveReason: 'destroyed' };
    await first.saveSession(retired);
    const owner = { orgId: 'org', ownerId: 'alice', ownerKind: 'user' };
    const grant = {
      ...owner,
      id: 'grant',
      label: 'example',
      hosts: ['example.org'],
      credential: { type: 'static' as const, header: 'authorization', scope: { projectId: 'project' } },
      secretCiphertext: 'opaque',
      createdAt: new Date(),
    };
    await first.insertGrant(grant);
    const id = 'binding';
    expect(await first.compareAndSetBinding({ id, expected: null, value: 'active' })).toBe(true);
    await stores[0]!.close();
    stores.shift();
    const reader = await open('reader');
    const peer = await open('peer');
    expect(await reader.getSession('run')).toMatchObject(retired);
    expect(await reader.listActiveGrants(owner)).toEqual([grant]);
    const revoke = { ...owner, id: grant.id, revokedAt: new Date() };
    expect(await peer.revokeGrant({ ...revoke, orgId: 'other' })).toBe(false);
    expect(await peer.revokeGrant(revoke)).toBe(true);
    expect(await reader.listActiveGrantsForOwners({ orgId: 'org', owners: [{ kind: 'user', id: 'alice' }] })).toEqual(
      [],
    );
    expect(await peer.compareAndSetBinding({ id, expected: 'active', value: 'revoked' })).toBe(true);
    expect(await reader.compareAndSetBinding({ id, expected: 'active', value: 'renewed' })).toBe(false);
    expect(await reader.getBinding({ id })).toBe('revoked');
  } finally {
    await Promise.all(stores.map(store => store.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
