import { expect, it, vi } from 'vitest';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryVaultStorage } from '../../storage/domains/vault/inmemory';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault } from './index';

async function setup() {
  const db = new InMemoryDB();
  const storage = new InMemoryVaultStorage({ db });
  await storage.init();
  const options = {
    storage,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'current', secret: 's'.repeat(32) }]),
  };
  const vault = new Vault({
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    ...options,
  });
  const scope = { orgId: 'org', userId: 'user' };
  const grant = await vault.grants.create({
    ...scope,
    label: 'private',
    hosts: ['api.example.com'],
    credential: { type: 'static', secret: 'protected-value' },
  });
  const token = await vault.startSession({
    sessionId: 'session',
    orgId: scope.orgId,
    principal: { userId: scope.userId },
    target: { type: 'server', serverId: 'server' },
  });
  const request = { method: 'GET', url: new URL('https://api.example.com/me') };
  return {
    db,
    vault: new Vault({
      encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
      ...options,
    }),
    scope,
    grant,
    input: { token, request },
  };
}

it('recovers encrypted grants through the domain and respects revocation', async () => {
  const { db, vault, scope, grant, input } = await setup();
  expect(JSON.stringify(db.vaultGrants.get(grant.id))).not.toContain('protected-value');
  expect(await vault.grants.list(scope)).toEqual([grant]);
  expect(await vault.check(input)).toMatchObject({ ok: true, headers: { authorization: 'protected-value' } });
  expect(await vault.grants.revoke({ ...scope, grantId: grant.id })).toBe(true);
  expect(await vault.check(input)).toMatchObject({ ok: false, status: 403 });
});

it('rejects modified grant and session rows before using credentials', async () => {
  const { db, vault, grant, input } = await setup();
  db.vaultGrants.get(grant.id)!.hosts.push('other.example.com');
  expect(await vault.check(input)).toMatchObject({ ok: false, status: 403 });
  db.vaultSessions.get('session')!.target = { type: 'server', serverId: 'other' };
  expect(await vault.check(input)).toMatchObject({ ok: false, status: 401 });
});

it('refuses an active session after its lease expires', async () => {
  vi.useFakeTimers();
  try {
    const { vault, input } = await setup();
    vi.advanceTimersByTime(300001);
    expect(await vault.check(input)).toMatchObject({ ok: false, status: 401 });
  } finally {
    vi.useRealTimers();
  }
});
