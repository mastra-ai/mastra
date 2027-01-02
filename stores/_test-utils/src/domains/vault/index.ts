import { randomUUID } from 'node:crypto';
import type { MastraStorage } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

function session() {
  return {
    sessionId: randomUUID(),
    orgId: 'org',
    principal: { userId: 'alice' },
    target: { type: 'server' as const, serverId: 'worker' },
    active: true,
    keyId: 'key',
    mac: 'initial',
    expiresAt: new Date(Date.now() + 60000),
  };
}

export function createVaultTests({ storage }: { storage: MastraStorage }) {
  describe('Vault leases', () => {
    it('rejects expired active inserts and renewals without changing the current lease', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const live = session();
      const expired = { ...live, expiresAt: new Date(Date.now() - 60_000), mac: 'expired' };
      expect(await vault.compareAndSetSession({ session: expired, expectedMac: null })).toBe(false);
      expect(await vault.compareAndSetSession({ session: live, expectedMac: null })).toBe(true);
      expect(await vault.compareAndSetSession({ session: expired, expectedMac: live.mac })).toBe(false);
      expect(await vault.getSession({ sessionId: live.sessionId })).toMatchObject(live);
    });
    it('cannot reactivate a retired session even with its current MAC', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const live = session();
      const retired = { ...live, active: false, mac: 'retired' };
      expect(await vault.compareAndSetSession({ session: live, expectedMac: null })).toBe(true);
      expect(await vault.compareAndSetSession({ session: retired, expectedMac: live.mac })).toBe(true);
      expect(await vault.compareAndSetSession({ session: live, expectedMac: retired.mac })).toBe(false);
      expect(await vault.getSession({ sessionId: live.sessionId })).toMatchObject(retired);
    });
    it('allows retirement but not renewal once the stored lease expires', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const live = session();
      const short = { ...live, expiresAt: new Date(Date.now() + 1000), mac: 'short' };
      expect(await vault.compareAndSetSession({ session: short, expectedMac: null })).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 1001));
      expect(await vault.compareAndSetSession({ session: live, expectedMac: short.mac })).toBe(false);
      expect(
        await vault.compareAndSetSession({
          session: { ...short, active: false, mac: 'retired' },
          expectedMac: short.mac,
        }),
      ).toBe(true);
    });
  });

  describe('Vault grant delegation', () => {
    it('persists delegateAgentId and agent owners through grant listing', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const orgId = randomUUID();
      const base = {
        orgId,
        label: 'github',
        hosts: ['api.github.com'],
        credential: { type: 'static' as const, header: 'authorization', prefix: 'Bearer ' },
        createdAt: new Date(),
        keyId: 'key',
        mac: 'mac',
      };
      const delegated = {
        ...base,
        id: randomUUID(),
        ownerKind: 'user' as const,
        ownerId: 'alice',
        delegateAgentId: 'agent-a',
      };
      const direct = { ...base, id: randomUUID(), ownerKind: 'user' as const, ownerId: 'alice' };
      const agentOwned = { ...base, id: randomUUID(), ownerKind: 'agent' as const, ownerId: 'agent-a' };
      const workloadOwned = { ...base, id: randomUUID(), ownerKind: 'workload' as const, ownerId: 'agent-a' };
      for (const g of [delegated, direct, agentOwned, workloadOwned]) await vault.insertGrant(g);

      const users = await vault.listActiveGrants({ orgId, ownerKind: 'user', ownerId: 'alice' });
      expect(users.find(g => g.id === delegated.id)?.delegateAgentId).toBe('agent-a');
      expect(users.find(g => g.id === direct.id)?.delegateAgentId).toBeUndefined();
      expect(users.find(g => g.id === direct.id)?.approvedAgentIds).toBeUndefined();
      expect(users.find(g => g.id === direct.id)?.expiresAt).toBeUndefined();
      const agents = await vault.listActiveGrants({ orgId, ownerKind: 'agent', ownerId: 'agent-a' });
      expect(agents.map(g => g.id)).toEqual([agentOwned.id]);
      const workloads = await vault.listActiveGrants({ orgId, ownerKind: 'workload', ownerId: 'agent-a' });
      expect(workloads.map(g => [g.id, g.ownerKind])).toEqual([[workloadOwned.id, 'workload']]);
    });

    it('round-trips source secrets and parent links unchanged', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const orgId = randomUUID();
      const base = {
        orgId,
        label: 'gcp',
        hosts: ['logging.googleapis.com'],
        createdAt: new Date(),
        keyId: 'key',
        mac: 'mac',
      };
      const source = {
        ...base,
        id: randomUUID(),
        ownerKind: 'user' as const,
        ownerId: 'alice',
        credential: { type: 'source' as const, source: 'gcp', params: { scopes: ['logging.write'], project: 'p' } },
        secretCiphertext: 'sealed',
      };
      const link = {
        ...base,
        id: randomUUID(),
        ownerKind: 'sandbox' as const,
        ownerId: 'binding',
        credential: { type: 'parent' as const, grantId: source.id },
      };
      for (const g of [source, link]) await vault.insertGrant(g);
      const [user] = await vault.listActiveGrants({ orgId, ownerKind: 'user', ownerId: 'alice' });
      expect(user).toMatchObject({ credential: source.credential, secretCiphertext: 'sealed' });
      const [sandbox] = await vault.listActiveGrants({ orgId, ownerKind: 'sandbox', ownerId: 'binding' });
      expect(sandbox!.credential).toEqual(link.credential);
      expect(sandbox!.secretCiphertext).toBeUndefined();
    });

    it('lists active grants linked to a parent, only in its org', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const orgId = randomUUID();
      const parentGrantId = randomUUID();
      const base = { label: 'p', hosts: ['api.example.com'], createdAt: new Date(), keyId: 'key', mac: 'mac' };
      const link = (ownerId: string, extra: object = {}) => ({
        ...base,
        id: randomUUID(),
        orgId,
        projectId: 'project',
        environmentId: ownerId,
        ownerKind: 'server' as const,
        ownerId,
        credential: { type: 'parent' as const, grantId: parentGrantId },
        ...extra,
      });
      const first = link('env-a');
      const second = link('env-b', { createdAt: new Date(Date.now() + 1000) });
      const revoked = link('env-c', { revokedAt: new Date() });
      const otherOrg = link('env-d', { orgId: randomUUID() });
      const otherParent = link('env-e', { credential: { type: 'parent' as const, grantId: randomUUID() } });
      const notALink = link('env-f', { credential: { type: 'static' as const, header: 'authorization' } });
      for (const g of [second, first, revoked, otherOrg, otherParent, notALink]) await vault.insertGrant(g);

      const rows = await vault.listActiveLinkedGrants({ orgId, parentGrantId });
      expect(rows.map(r => r.id)).toEqual([first.id, second.id]);
      expect(rows[0]).toMatchObject({ ownerKind: 'server', ownerId: 'env-a', environmentId: 'env-a' });
    });

    it('lists, resolves and revokes environment-owned grants', async ctx => {
      const vault = await storage.getStore('vault');
      if (!vault) return ctx.skip();
      const scope = { orgId: randomUUID(), projectId: 'project', environmentId: 'prod' };
      const owner = { ownerKind: 'environment' as const, ownerId: 'prod' };
      const grant = {
        ...scope,
        ...owner,
        id: randomUUID(),
        label: 'env',
        hosts: ['api.example.com'],
        credential: { type: 'source' as const, source: 'src', params: {} },
        approvedAgentIds: ['marlow', 'sally'],
        expiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
        keyId: 'key',
        mac: 'mac',
      };
      await vault.insertGrant(grant);
      const [saved] = await vault.listActiveGrants({ ...scope, ...owner });
      expect(saved).toMatchObject({ approvedAgentIds: grant.approvedAgentIds, expiresAt: grant.expiresAt });
      expect((await vault.listActiveGrants({ ...scope, ...owner })).map(g => g.ownerKind)).toEqual(['environment']);
      const forOwners = await vault.listActiveGrantsForOwners({
        ...scope,
        owners: [
          { kind: 'agent', id: 'marlow' },
          { kind: 'environment', id: 'prod' },
        ],
      });
      expect(forOwners.map(g => g.id)).toEqual([grant.id]);
      expect(
        await vault.revokeGrant({
          ...scope,
          ...owner,
          id: grant.id,
          revokedAt: new Date(),
          expectedMac: 'mac',
          keyId: 'key',
          mac: 'mac2',
        }),
      ).toBe(true);
      expect(await vault.listActiveGrants({ ...scope, ...owner })).toEqual([]);
    });
  });
}
