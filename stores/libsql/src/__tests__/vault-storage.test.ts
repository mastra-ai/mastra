import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { expect, it, vi } from 'vitest';
import * as clients from '../shared/create-client';
import { LibSQLStore, VaultLibSQL } from '../storage';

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

it('reads revoked bindings from the primary even when the replica still authorizes them', async () => {
  const local = clients.createClient({ url: ':memory:' });
  const primary = clients.createClient({ url: ':memory:' });
  const factory = vi.spyOn(clients, 'createClient').mockImplementation(config => (config.syncUrl ? local : primary));
  const store = new LibSQLStore({
    id: 'replica',
    url: 'file:replica.db',
    syncUrl: 'libsql://my-db.turso.io',
    disableInit: true,
  });
  try {
    const vault = await store.getStore('vault');
    if (!vault) throw new Error('Vault storage missing');
    await vault.init();
    const id = 'binding';
    await vault.compareAndSetBinding({ id, expected: null, value: 'active' });
    await local.execute('CREATE TABLE IF NOT EXISTS mastra_vault_bindings (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await local.execute("INSERT OR REPLACE INTO mastra_vault_bindings VALUES ('binding','active')");
    expect(await vault.getBinding({ id })).toBe('active');
    await primary.execute("UPDATE mastra_vault_bindings SET value='revoked'");
    expect(await vault.getBinding({ id })).toBe('revoked');
    primary.close();
    await expect(vault.getBinding({ id })).rejects.toThrow();
  } finally {
    factory.mockRestore();
    await store.close();
  }
});

it('keeps other domains available without trusting an injected file client for Vault', async () => {
  const client = clients.createClient({ url: ':memory:' });
  const store = new LibSQLStore({ id: 'injected', client });
  try {
    await store.init();
    expect(store.stores.vault).toBeUndefined();
    expect(() => new VaultLibSQL({ client })).toThrow(/primary client/);
  } finally {
    await store.close();
  }
});

it('adds delegateAgentId to grant tables created before delegation existed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-libsql-upgrade-'));
  const url = `file:${join(dir, 'vault.db')}`;
  const legacy = new LibSQLStore({ id: 'legacy', url });
  try {
    await legacy.init();
    const vault = await legacy.getStore('vault');
    if (!vault) throw new Error('Vault storage missing');
    const raw = createClient({ url });
    await raw.execute('ALTER TABLE "mastra_vault_grants" DROP COLUMN "delegateAgentId"');
    raw.close();
    await vault.init();
    const grant = {
      id: 'g',
      orgId: 'org',
      ownerKind: 'user' as const,
      ownerId: 'alice',
      label: 'github',
      hosts: ['api.github.com'],
      credential: { type: 'static' as const, header: 'authorization' },
      delegateAgentId: 'agent-a',
      createdAt: new Date(),
      keyId: 'key',
      mac: 'mac',
    };
    await vault.insertGrant(grant);
    const [stored] = await vault.listActiveGrants({ orgId: 'org', ownerKind: 'user', ownerId: 'alice' });
    expect(stored?.delegateAgentId).toBe('agent-a');
  } finally {
    await legacy.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('upgrades the grant table when initializers race', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-libsql-race-'));
  const url = `file:${join(dir, 'vault.db')}`;
  await new VaultLibSQL({ url }).init();
  const seed = createClient({ url });
  await seed.execute('ALTER TABLE "mastra_vault_grants" DROP COLUMN "delegateAgentId"');
  try {
    await Promise.all(Array.from({ length: 4 }, () => new VaultLibSQL({ url }).init()));
    const columns = await seed.execute('PRAGMA table_info("mastra_vault_grants")');
    expect(columns.rows.filter(c => c.name === 'delegateAgentId')).toHaveLength(1);
  } finally {
    seed.close();
  }
});
