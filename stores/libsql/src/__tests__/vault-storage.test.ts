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
    const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
    const session = {
      ...scope,
      sessionId: 'run',
      principal: { userId: 'alice', agentId: 'agent' },
      target: { type: 'server' as const, serverId: 'worker' },
      bindingId: 'binding',
      active: true,
      keyId: 'key',
      mac: 'initial',
      expiresAt: new Date(Date.now() + 60000),
    };
    expect(await first.compareAndSetSession({ session, expectedMac: null })).toBe(true);
    expect(await first.compareAndSetSession({ session, expectedMac: null })).toBe(false);
    const retired = { ...session, mac: 'retired', active: false, inactiveReason: 'destroyed' };
    expect(await first.compareAndSetSession({ session: retired, expectedMac: session.mac })).toBe(true);
    expect(await first.compareAndSetSession({ session, expectedMac: session.mac })).toBe(false);
    const owner = { ...scope, ownerId: 'alice', ownerKind: 'user' as const };
    const grant = {
      ...owner,
      id: 'grant',
      keyId: 'key',
      mac: 'live',
      label: 'example',
      hosts: ['example.org'],
      credential: { type: 'static' as const, header: 'authorization' },
      secretCiphertext: 'opaque',
      createdAt: new Date(),
    };
    await first.insertGrant(grant);
    await expect(first.insertGrant({ ...grant, projectId: 'other' })).rejects.toThrow();
    const revoke = {
      ...owner,
      id: grant.id,
      revokedAt: new Date(),
      expectedMac: grant.mac,
      keyId: 'next',
      mac: 'revoked',
    };
    const owners = [
      { kind: 'agent' as const, id: 'agent' },
      { kind: 'user' as const, id: 'alice' },
    ];
    for (const mismatch of [{ projectId: 'other' }, { environmentId: 'dev' }, { environmentId: undefined }]) {
      expect(await first.listActiveGrants({ ...owner, ...mismatch })).toEqual([]);
      expect(await first.listActiveGrantsForOwners({ ...scope, ...mismatch, owners })).toEqual([]);
      expect(await first.revokeGrant({ ...revoke, ...mismatch })).toBe(false);
    }
    const agentGrant = {
      ...grant,
      id: 'agent',
      ownerKind: 'agent' as const,
      ownerId: 'agent',
      createdAt: new Date(grant.createdAt.getTime() + 1000),
    };
    await first.insertGrant(agentGrant);
    expect(await first.listActiveGrantsForOwners({ ...scope, owners })).toEqual([agentGrant, grant]);
    const id = 'binding';
    expect(await first.compareAndSetBinding({ id, expected: null, value: 'active' })).toBe(true);
    await stores[0]!.close();
    stores.shift();
    const reader = await open('reader');
    const peer = await open('peer');
    expect(await reader.getSession({ sessionId: 'run' })).toMatchObject(retired);
    expect(await reader.listActiveGrants(owner)).toEqual([grant]);

    expect(await peer.revokeGrant({ ...revoke, orgId: 'other' })).toBe(false);
    expect(await peer.revokeGrant({ ...revoke, expectedMac: 'stale' })).toBe(false);
    expect(await peer.revokeGrant(revoke)).toBe(true);
    expect(await reader.listActiveGrantsForOwners({ ...scope, owners: [{ kind: 'user', id: 'alice' }] })).toEqual([]);
    expect(await peer.compareAndSetBinding({ id, expected: 'active', value: 'revoked' })).toBe(true);
    expect(await reader.compareAndSetBinding({ id, expected: 'active', value: 'renewed' })).toBe(false);
    expect(await reader.getBinding({ id })).toBe('revoked');
  } finally {
    await Promise.all(stores.map(store => store.close()));
    await rm(dir, { recursive: true, force: true });
  }
});
