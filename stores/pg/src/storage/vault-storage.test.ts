import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { PostgresStore } from '../storage';

it('preserves retired sessions, grant isolation and binding fences across PostgreSQL restarts', async () => {
  const schemaName = `vault_${randomUUID().replaceAll('-', '')}`;
  const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
  const admin = new Pool({ connectionString });
  const stores: PostgresStore[] = [];
  async function open(id: string) {
    const store = new PostgresStore({ id, connectionString, schemaName });
    stores.push(store);
    await store.init();
    const vault = await store.getStore('vault');
    if (!vault) throw new Error('Vault storage missing');
    return vault;
  }
  try {
    const [first, contender] = await Promise.all([open('writer'), open('contender')]);
    const wins = await Promise.all(
      [first, contender].map((store, i) =>
        store.compareAndSetBinding({ id: 'race', expected: null, value: String(i) }),
      ),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
    const session = {
      ...scope,
      sessionId: 'run',
      principal: { userId: 'alice', agentId: 'agent' },
      target: { type: 'server' as const, serverId: 'worker' },
      bindingId: 'binding',
      active: true,
    };
    await first.saveSession(session);
    const retired = { ...session, active: false, inactiveReason: 'destroyed' };
    await first.saveSession(retired);
    const owner = { ...scope, ownerId: 'alice', ownerKind: 'user' as const };
    const grant = {
      ...owner,
      id: 'grant',
      label: 'example',
      hosts: ['example.org'],
      credential: { type: 'static' as const, header: 'authorization' },
      secretCiphertext: 'opaque',
      createdAt: new Date('2026-03-08T01:59:59.123-08:00'),
    };
    await first.insertGrant(grant);
    const timestamps = async () =>
      (
        await admin.query(`SELECT "createdAtZ", "revokedAtZ" FROM "${schemaName}".mastra_vault_grants WHERE id = $1`, [
          grant.id,
        ])
      ).rows[0];
    expect(await timestamps()).toEqual({ createdAtZ: grant.createdAt, revokedAtZ: null });
    await expect(first.insertGrant({ ...grant, projectId: 'other' })).rejects.toThrow();
    const owners = [
      { kind: 'agent' as const, id: 'agent' },
      { kind: 'user' as const, id: 'alice' },
    ];
    for (const mismatch of [{ projectId: 'other' }, { environmentId: 'dev' }, { environmentId: undefined }]) {
      expect(await first.listActiveGrants({ ...owner, ...mismatch })).toEqual([]);
      expect(await first.listActiveGrantsForOwners({ ...scope, ...mismatch, owners })).toEqual([]);
      expect(await first.revokeGrant({ ...owner, ...mismatch, id: grant.id, revokedAt: new Date() })).toBe(false);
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
    const revoke = { ...owner, id: grant.id, revokedAt: new Date() };
    expect(await peer.revokeGrant({ ...revoke, orgId: 'other' })).toBe(false);
    expect(await peer.revokeGrant(revoke)).toBe(true);
    expect(await timestamps()).toEqual({ createdAtZ: grant.createdAt, revokedAtZ: revoke.revokedAt });
    expect(await reader.listActiveGrantsForOwners({ ...scope, owners: [{ kind: 'user', id: 'alice' }] })).toEqual([]);
    expect(await peer.compareAndSetBinding({ id, expected: 'active', value: 'revoked' })).toBe(true);
    expect(await reader.compareAndSetBinding({ id, expected: 'active', value: 'renewed' })).toBe(false);
    expect(await reader.getBinding({ id })).toBe('revoked');
  } finally {
    await Promise.all(stores.map(store => store.close()));
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await admin.end();
    }
  }
});
