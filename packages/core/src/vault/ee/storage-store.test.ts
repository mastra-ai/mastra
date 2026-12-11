import { describe, expect, it } from 'vitest';
import type { VaultStorage } from '../../storage/domains/vault/base';
import { InMemoryStore } from '../../storage/mock';
import { StorageVaultStore } from './storage-store';
import { HmacGrantSigner, SecretBox, Vault } from './index';

const KEY = 'k'.repeat(32);

async function setup() {
  const storage = new InMemoryStore();
  const domain = (await storage.getStore('vault')) as VaultStorage;
  const store = new StorageVaultStore({ storage: domain, encryptionKey: KEY });
  const vault = new Vault({ store, signer: new HmacGrantSigner([{ id: 'k1', secret: KEY }]) });
  return { domain, store, vault };
}

describe('StorageVaultStore', () => {
  it('stores static secrets encrypted and attaches them through the vault', async () => {
    const { domain, vault } = await setup();
    const grant = await vault.addGrant({
      orgId: 'org',
      owner: { kind: 'user', id: 'u1' },
      label: 'github',
      hosts: ['api.github.com'],
      credential: { type: 'static', secret: 'ghp_secret', prefix: 'Bearer ' },
    });

    const [row] = await domain.listActiveGrants({ orgId: 'org', ownerKind: 'user', ownerId: 'u1' });
    expect(row!.secretCiphertext).toMatch(/^v1\./);
    expect(JSON.stringify(row)).not.toContain('ghp_secret');

    const sessionId = 's1';
    const token = await vault.startSession({ sessionId, orgId: 'org', user: { kind: 'user', id: 'u1' } });
    const decision = await vault.check(token, { method: 'GET', url: new URL('https://api.github.com/user') });
    expect(decision).toMatchObject({
      ok: true,
      grant: { id: grant.id },
      headers: { authorization: 'Bearer ghp_secret' },
    });
  });

  it('prefers agent grants over user grants and honours revocation', async () => {
    const { vault } = await setup();
    const user = { kind: 'user' as const, id: 'u1' };
    const agent = { kind: 'agent' as const, id: 'a1' };
    const common = { orgId: 'org', label: 'x', hosts: ['*.example.com'] };
    await vault.addGrant({ ...common, owner: user, credential: { type: 'static', secret: 'user-key' } });
    const agentGrant = await vault.addGrant({
      ...common,
      owner: agent,
      credential: { type: 'static', secret: 'agent-key' },
    });

    const sessionId = 's1';
    const token = await vault.startSession({ sessionId, orgId: 'org', user, agent });
    expect(await vault.check(token, { method: 'GET', url: new URL('https://api.example.com') })).toMatchObject({
      headers: { authorization: 'agent-key' },
    });

    expect(await vault.revokeGrant(agent, 'org', agentGrant.id)).toBe(true);
    expect(await vault.check(token, { method: 'GET', url: new URL('https://api.example.com') })).toMatchObject({
      headers: { authorization: 'user-key' },
    });
  });

  it('refuses ended sessions loaded from storage', async () => {
    const { vault } = await setup();
    const sessionId = 's1';
    const token = await vault.startSession({ sessionId, orgId: 'org', user: { kind: 'user', id: 'u1' } });
    await vault.endSession(sessionId);
    expect(await vault.check(token, { method: 'GET', url: new URL('https://api.github.com') })).toMatchObject({
      ok: false,
    });
  });

  it('rejects ciphertext moved onto another grant', async () => {
    const box = new SecretBox(KEY);
    const sealed = await box.seal('secret', 'grant-a');
    await expect(box.open(sealed, 'grant-b')).rejects.toThrow();
    expect(await box.open(sealed, 'grant-a')).toBe('secret');
  });

  it('requires an encryption key for static secrets', async () => {
    const { domain } = await setup();
    const prev = process.env.MASTRA_VAULT_ENCRYPTION_KEY;
    delete process.env.MASTRA_VAULT_ENCRYPTION_KEY;
    try {
      await expect(
        new StorageVaultStore({ storage: domain }).addGrant({
          orgId: 'org',
          owner: { kind: 'user', id: 'u1' },
          label: 'x',
          hosts: ['a.com'],
          credential: { type: 'static', secret: 's' },
        }),
      ).rejects.toThrow(/encryption/);
    } finally {
      if (prev !== undefined) process.env.MASTRA_VAULT_ENCRYPTION_KEY = prev;
    }
  });
});
