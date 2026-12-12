import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import { RequestContext } from '../../request-context';
import type { VaultStorage } from '../../storage/domains/vault/base';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { VAULT_TOKEN_KEY } from './client';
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
  it('lets a tool use a persisted grant across Mastra instances until revocation', async ({ onTestFinished }) => {
    vi.stubEnv('MASTRA_VAULT_ENCRYPTION_KEY', KEY);
    onTestFinished(() => vi.unstubAllEnvs());
    const server = createServer((req, res) => {
      res.writeHead(req.headers.authorization === 'Bearer local-secret' ? 200 : 401).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(() => {
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP address');
    const storage = new InMemoryStore();
    const app = () => new Mastra({ storage, vault: new Vault({ allowInsecureHttp: true }) });
    const vault = app().getVault()!;
    const owner = { kind: 'user', id: 'alice' } as const;
    const grant = await vault.addGrant({
      orgId: 'org',
      owner,
      label: 'local',
      hosts: ['127.0.0.1'],
      credential: { type: 'static', secret: 'local-secret', prefix: 'Bearer ' },
    });
    const mastra = app();
    const token = await mastra.getVault()!.startSession({ orgId: 'org', user: owner });
    const requestContext = new RequestContext([[VAULT_TOKEN_KEY, token]]);
    const tool = createTool({
      id: 'local',
      description: 'Read local service',
      execute: async (_, context) => (await context.vault!.fetch(`http://127.0.0.1:${address.port}/`)).status,
    });
    const run = () => tool.execute!({}, { mastra, requestContext });
    expect(await run()).toBe(200);
    expect(await vault.revokeGrant({ owner, orgId: 'org', grantId: grant.id })).toBe(true);
    expect(await run()).toBe(403);
  });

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
    expect(
      await vault.check({ token, request: { method: 'GET', url: new URL('https://api.example.com') } }),
    ).toMatchObject({
      headers: { authorization: 'agent-key' },
    });

    expect(await vault.revokeGrant({ owner: agent, orgId: 'org', grantId: agentGrant.id })).toBe(true);
    expect(
      await vault.check({ token, request: { method: 'GET', url: new URL('https://api.example.com') } }),
    ).toMatchObject({
      headers: { authorization: 'user-key' },
    });
  });

  it('refuses ended sessions loaded from storage', async () => {
    const { vault } = await setup();
    const sessionId = 's1';
    const token = await vault.startSession({ sessionId, orgId: 'org', user: { kind: 'user', id: 'u1' } });
    await vault.endSession({ sessionId });
    expect(
      await vault.check({ token, request: { method: 'GET', url: new URL('https://api.github.com') } }),
    ).toMatchObject({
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
