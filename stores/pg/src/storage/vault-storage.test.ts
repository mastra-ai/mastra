import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { PostgresStore, VaultPG } from '../storage';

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
    const first = new VaultPG({ pool: admin, schemaName });
    await first.init();
    const contender = await open('contender');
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
      keyId: 'initial',
      mac: 'issued',
      expiresAt: new Date(Date.now() + 60000),
    };
    const create = { session, expectedMac: null };
    expect(await first.compareAndSetSession({ ...create, expectedMac: 'missing' })).toBe(false);
    expect(await first.compareAndSetSession({ ...create, session: { ...session, expiresAt: new Date(0) } })).toBe(
      false,
    );
    expect(await first.compareAndSetSession(create)).toBe(true);
    expect(await contender.compareAndSetSession(create)).toBe(false);
    const renewals = ['a', 'b'].map(mac => ({
      ...session,
      mac,
      keyId: 'next',
      expiresAt: new Date(Date.now() + 120000),
    }));
    const results = await Promise.all(
      [first, contender].map((store, i) =>
        store.compareAndSetSession({ session: renewals[i]!, expectedMac: session.mac }),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const renewed = renewals[results.indexOf(true)]!;
    expect(await first.getSession({ sessionId: 'run' })).toEqual(renewed);
    const retired = { ...renewed, active: false, inactiveReason: 'destroyed', mac: 'retired' };
    expect(await first.compareAndSetSession({ session: retired, expectedMac: renewed.mac })).toBe(true);
    expect(await contender.compareAndSetSession({ session, expectedMac: retired.mac })).toBe(false);
    const expired = { ...session, sessionId: 'expired' };
    expect(await first.compareAndSetSession({ session: expired, expectedMac: null })).toBe(true);
    await admin.query(
      `UPDATE "${schemaName}".mastra_vault_sessions SET "expiresAtZ"=clock_timestamp() WHERE "sessionId"='expired'`,
    );
    expect(await contender.compareAndSetSession({ session: expired, expectedMac: expired.mac })).toBe(false);
    const owner = { ...scope, ownerId: 'alice', ownerKind: 'user' as const };
    const grant = {
      ...owner,
      id: 'grant',
      keyId: 'initial',
      mac: 'granted',
      label: 'example',
      hosts: ['example.org'],
      credential: { type: 'static' as const, header: 'authorization' },
      secretCiphertext: 'opaque',
      createdAt: new Date('2026-03-08T01:59:59.123-08:00'),
    };
    const revoke = {
      ...owner,
      id: grant.id,
      revokedAt: new Date(),
      expectedMac: grant.mac,
      keyId: 'next',
      mac: 'revoked',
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
    expect(await peer.revokeGrant({ ...revoke, expectedMac: 'stale' })).toBe(false);
    expect(await peer.revokeGrant({ ...revoke, orgId: 'other' })).toBe(false);
    expect((await Promise.all([peer.revokeGrant(revoke), reader.revokeGrant(revoke)])).filter(Boolean)).toHaveLength(1);
    expect(
      (await admin.query(`SELECT "keyId",mac FROM "${schemaName}".mastra_vault_grants WHERE id=$1`, [grant.id]))
        .rows[0],
    ).toEqual({ keyId: revoke.keyId, mac: revoke.mac });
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

it('adds delegateAgentId to grant tables created before delegation existed', async () => {
  const schemaName = `vault_${randomUUID().replaceAll('-', '')}`;
  const connectionString = process.env.DB_URL || 'postgresql://postgres:postgres@localhost:5434/mastra';
  const admin = new Pool({ connectionString });
  try {
    const vault = new VaultPG({ pool: admin, schemaName });
    await vault.init();
    await admin.query(`ALTER TABLE "${schemaName}"."mastra_vault_grants" DROP COLUMN "delegateAgentId"`);
    await new VaultPG({ pool: admin, schemaName }).init();
    await vault.insertGrant({
      id: 'g',
      orgId: 'org',
      ownerKind: 'user',
      ownerId: 'alice',
      label: 'github',
      hosts: ['api.github.com'],
      credential: { type: 'static', header: 'authorization' },
      delegateAgentId: 'agent-a',
      createdAt: new Date(),
      keyId: 'key',
      mac: 'mac',
    });
    const [stored] = await vault.listActiveGrants({ orgId: 'org', ownerKind: 'user', ownerId: 'alice' });
    expect(stored?.delegateAgentId).toBe('agent-a');
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await admin.end();
  }
});
