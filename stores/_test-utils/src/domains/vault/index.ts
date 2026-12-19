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
      const expired = { ...live, expiresAt: new Date(), mac: 'expired' };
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
      for (const g of [delegated, direct, agentOwned]) await vault.insertGrant(g);

      const users = await vault.listActiveGrants({ orgId, ownerKind: 'user', ownerId: 'alice' });
      expect(users.find(g => g.id === delegated.id)?.delegateAgentId).toBe('agent-a');
      expect(users.find(g => g.id === direct.id)?.delegateAgentId).toBeUndefined();
      const agents = await vault.listActiveGrants({ orgId, ownerKind: 'agent', ownerId: 'agent-a' });
      expect(agents.map(g => g.id)).toEqual([agentOwned.id]);
    });
  });
}
