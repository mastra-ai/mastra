import type { MastraStorage, VaultStorage } from '@mastra/core/storage';
import { HmacGrantSigner, StorageVaultStore, Vault } from '@mastra/core/vault/ee';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

const KEY = 'k'.repeat(32);
const user = { kind: 'user' as const, id: 'u1' };
const agent = { kind: 'agent' as const, id: 'a1' };

export function createVaultTests({ storage }: { storage: MastraStorage }) {
  const describeVault = storage.stores?.vault ? describe : describe.skip;

  let domain: VaultStorage;
  let vault: Vault;

  describeVault('Vault Storage', () => {
    beforeAll(async () => {
      const store = await storage.getStore('vault');
      if (!store) throw new Error('Vault storage not found');
      domain = store;
    });

    beforeEach(async () => {
      await domain.dangerouslyClearAll();
      vault = new Vault({
        store: new StorageVaultStore({ storage: domain, encryptionKey: KEY }),
        signer: new HmacGrantSigner([{ id: 'k1', secret: KEY }]),
      });
    });

    it('recovers scoped grants without rotating and fences stale replicas after revoke', async () => {
      const replica = () =>
        new Vault({
          store: new StorageVaultStore({ storage: domain, encryptionKey: KEY }),
          signer: new HmacGrantSigner([{ id: 'k1', secret: KEY }]),
          onAudit: () => {},
        });
      const options = {
        target: { type: 'sandbox', id: 'box' },
        delivery: { type: 'remote' },
        proxyUrl: 'https://proxy.example.com',
        orgId: 'org',
        projectId: 'project',
        environmentId: 'dev',
        userId: 'user',
      } as const;
      const first = await replica().bind(options);
      const lookup = { ...options, bindingId: first.id };
      for (const key of ['userId', 'orgId', 'environmentId', 'projectId'])
        await expect(replica().getBinding({ ...lookup, [key]: 'other' })).rejects.toThrow('unavailable');
      const second = await replica().getBinding(lookup);
      const grant = await second.grants.add({
        label: 'api',
        hosts: ['api.example.com'],
        credential: { type: 'static', secret: 'key' },
      });
      const check = (token: string) =>
        replica().check({ token, request: { method: 'GET', url: new URL('https://api.example.com') } });
      const token = first.config.env.MASTRA_VAULT_TOKEN!;
      expect(await check(token)).toMatchObject({ headers: { authorization: 'key' } });
      await second.grants.revoke({ grantId: grant.id });
      expect(await first.grants.list()).toEqual([]);
      expect(await check(token)).not.toHaveProperty('headers.authorization');
      await Promise.all([first.renew().catch(() => null), second.revoke()]);
      await expect(first.renew()).rejects.toThrow('revoked');
      await expect(replica().getBinding(lookup)).rejects.toThrow('revoked');
    });

    it('isolates the same owner and host across deployment scopes', async () => {
      for (const environmentId of ['dev', 'prod']) {
        await vault.addGrant({
          orgId: 'org',
          owner: user,
          projectId: 'p',
          environmentId,
          label: 'api',
          hosts: ['api.example.com'],
          credential: { type: 'static', secret: environmentId },
        });
      }
      const check = async (metadata: Record<string, string>) =>
        vault.check({
          token: await vault.startSession({ orgId: 'org', user, metadata }),
          request: { method: 'GET', url: new URL('https://api.example.com') },
        });
      expect(await check({})).toMatchObject({ ok: false });
      expect(await check({ projectId: 'other', environmentId: 'prod' })).toMatchObject({ ok: false });
      expect(await check({ projectId: 'p', environmentId: 'prod' })).toMatchObject({
        headers: { authorization: 'prod' },
      });
    });

    it('persists static secrets encrypted and attaches them on check', async () => {
      const grant = await vault.addGrant({
        orgId: 'org',
        owner: user,
        label: 'github',
        hosts: ['api.github.com'],
        credential: { type: 'static', secret: 'ghp_secret', prefix: 'Bearer ' },
      });

      const rows = await domain.listActiveGrants({ orgId: 'org', ownerKind: 'user', ownerId: 'u1' });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.hosts).toEqual(['api.github.com']);
      expect(rows[0]!.createdAt).toBeInstanceOf(Date);
      expect(JSON.stringify(rows[0])).not.toContain('ghp_secret');

      const token = await vault.startSession({ sessionId: 's1', orgId: 'org', user, metadata: { sandbox: 'sb1' } });
      expect(await domain.getSession('s1')).toMatchObject({
        orgId: 'org',
        user,
        active: true,
        metadata: { sandbox: 'sb1' },
      });

      const decision = await vault.check({
        token,
        request: { method: 'GET', url: new URL('https://api.github.com/user') },
      });
      expect(decision).toMatchObject({
        ok: true,
        grant: { id: grant.id },
        headers: { authorization: 'Bearer ghp_secret' },
      });
    });

    it('prefers agent grants, honours revocation, and isolates orgs', async () => {
      const common = { orgId: 'org', label: 'x', hosts: ['*.example.com'] };
      await vault.addGrant({ ...common, owner: user, credential: { type: 'static', secret: 'user-key' } });
      const agentGrant = await vault.addGrant({
        ...common,
        owner: agent,
        credential: { type: 'static', secret: 'agent-key' },
      });
      await vault.addGrant({
        ...common,
        orgId: 'other',
        owner: agent,
        credential: { type: 'static', secret: 'other-key' },
      });

      const token = await vault.startSession({ sessionId: 's1', orgId: 'org', user, agent });
      const req = { method: 'GET', url: new URL('https://api.example.com') };
      expect(await vault.check({ token, request: req })).toMatchObject({ headers: { authorization: 'agent-key' } });

      expect(await vault.revokeGrant({ owner: agent, orgId: 'org', grantId: agentGrant.id })).toBe(true);
      expect(await vault.revokeGrant({ owner: agent, orgId: 'org', grantId: agentGrant.id })).toBe(false);
      expect(await vault.check({ token, request: req })).toMatchObject({ headers: { authorization: 'user-key' } });
    });

    it('refuses ended sessions and unmatched hosts', async () => {
      await vault.addGrant({
        orgId: 'org',
        owner: user,
        label: 'x',
        hosts: ['api.example.com'],
        credential: { type: 'static', secret: 'key' },
      });
      const token = await vault.startSession({ sessionId: 's1', orgId: 'org', user });

      expect(await vault.check({ token, request: { method: 'GET', url: new URL('https://evil.com') } })).toMatchObject({
        ok: false,
      });

      await vault.endSession({ sessionId: 's1', reason: 'revoked' });
      expect(await domain.getSession('s1')).toMatchObject({ active: false, inactiveReason: 'revoked' });
      expect(
        await vault.check({ token, request: { method: 'GET', url: new URL('https://api.example.com') } }),
      ).toMatchObject({
        ok: false,
      });
    });
  });
}
