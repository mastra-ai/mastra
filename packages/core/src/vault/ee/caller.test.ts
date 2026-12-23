import { describe, expect, it } from 'vitest';
import { Mastra } from '../../mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault } from './index';
import type { VaultOptions } from './index';

async function vaultWith(opts: Partial<VaultOptions> = {}) {
  const db = new InMemoryStore();
  await db.init();
  return new Vault({
    storage: (await db.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    ...opts,
  });
}

function withUser(user: unknown) {
  const ctx = new RequestContext();
  ctx.set(MASTRA_NORMALIZED_USER_KEY, user);
  return ctx;
}

describe('Vault tool callers', () => {
  it('acts as the authenticated user and running agent by default', async () => {
    const vault = await vaultWith();
    expect(await vault.caller({ requestContext: withUser({ id: 'u1' }), agentId: 'a1' })).toEqual({
      orgId: 'default',
      principal: { userId: 'u1', agentId: 'a1' },
    });
    expect(await vault.caller({ requestContext: withUser({ id: 'u1' }) })).toEqual({
      orgId: 'default',
      principal: { userId: 'u1' },
    });
  });

  it('falls back to the agent alone when no user is authenticated', async () => {
    const vault = await vaultWith({ orgId: 'acme' });
    expect(await vault.caller({ requestContext: new RequestContext(), agentId: 'a1' })).toEqual({
      orgId: 'acme',
      principal: { agentId: 'a1' },
    });
  });

  it('denies calls with no user and no agent', async () => {
    const vault = await vaultWith();
    expect(await vault.caller({ requestContext: new RequestContext() })).toBeNull();
    expect(await vault.caller({})).toBeNull();
  });

  it('ignores a caller-supplied user key', async () => {
    const vault = await vaultWith();
    const ctx = new RequestContext();
    ctx.set('user', { id: 'victim' });
    expect(await vault.caller({ requestContext: ctx })).toBeNull();
    expect(await vault.caller({ requestContext: ctx, agentId: 'a1' })).toEqual({
      orgId: 'default',
      principal: { agentId: 'a1' },
    });
  });

  it('ignores a user without a usable id', async () => {
    const vault = await vaultWith();
    for (const user of [{}, { id: '' }, { id: '  ' }, { id: 42 }, 'u1', null]) {
      expect(await vault.caller({ requestContext: withUser(user) })).toBeNull();
    }
  });

  it('lets scope override the default and deny with null', async () => {
    const seen: unknown[] = [];
    const vault = await vaultWith({
      orgId: 'ignored',
      scope: async ({ requestContext, agentId, toolName }) => {
        seen.push({ agentId, toolName });
        const user = requestContext?.get(MASTRA_NORMALIZED_USER_KEY) as { id: string } | undefined;
        return user ? { orgId: 'org', projectId: 'p', environmentId: 'e', principal: { userId: user.id } } : null;
      },
    });
    expect(await vault.caller({ requestContext: withUser({ id: 'u1' }), agentId: 'a1', toolName: 't' })).toEqual({
      orgId: 'org',
      projectId: 'p',
      environmentId: 'e',
      principal: { userId: 'u1' },
    });
    // scope wins even when the default would have allowed the agent
    expect(await vault.caller({ requestContext: new RequestContext(), agentId: 'a1' })).toBeNull();
    expect(seen).toEqual([
      { agentId: 'a1', toolName: 't' },
      { agentId: 'a1', toolName: undefined },
    ]);
  });
});

describe('Mastra vault option', () => {
  it('exposes the configured Vault through getVault()', async () => {
    const vault = await vaultWith();
    expect(new Mastra({ vault }).getVault()).toBe(vault);
    expect(new Mastra({}).getVault()).toBeUndefined();
  });
});
