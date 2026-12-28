import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { LocalEncryption } from './encryption';
import { Vault, HmacGrantSigner } from './index';
import type { LocalEncryptionKey } from './index';

const OLD = { id: 'k2025', secret: 'o'.repeat(32) };
const NEW = { id: 'k2026', secret: 'n'.repeat(32) };
const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const request = { method: 'GET', url: new URL('https://api.example.com/user') };

async function vaults() {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  const signer = new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]);
  return (keys: readonly LocalEncryptionKey[]) =>
    new Vault({ storage, signer, encryption: new LocalEncryption({ keys }), allowedHosts: ['api.example.com'] });
}

async function check(vault: Vault, sessionId: string) {
  const token = await vault.startSession({
    ...scope,
    sessionId,
    principal: { userId: 'alice' },
    target: { type: 'server', serverId: 'api' },
  });
  return vault.check({ token, request });
}

it('keeps secrets sealed under a retired key readable after rotating to a new one', async () => {
  const open = await vaults();
  await open([OLD]).grants.create({
    ...scope,
    userId: 'alice',
    hosts: ['api.example.com'],
    label: 'api',
    credential: { type: 'static', secret: 'sealed-under-old' },
  });

  const rotated = open([NEW, OLD]);
  expect(await check(rotated, 'after-rotation')).toMatchObject({
    ok: true,
    headers: { authorization: 'sealed-under-old' },
  });

  // New grants seal under the new key, so they survive retiring the old one.
  await rotated.grants.create({
    ...scope,
    userId: 'bob',
    hosts: ['api.example.com'],
    label: 'api',
    credential: { type: 'static', secret: 'sealed-under-new' },
  });
  const retired = open([NEW]);
  const bob = await retired.startSession({
    ...scope,
    sessionId: 'bob',
    principal: { userId: 'bob' },
    target: { type: 'server', serverId: 'api' },
  });
  expect(await retired.check({ token: bob, request })).toMatchObject({
    ok: true,
    headers: { authorization: 'sealed-under-new' },
  });

  // Dropping the key a secret was sealed with fails closed instead of decrypting with the wrong key.
  expect(await check(retired, 'old-key-dropped')).toMatchObject({
    ok: false,
    status: 502,
    error: expect.objectContaining({ message: expect.stringMatching(/unknown key/) }),
  });
});

it('names the sealing key and rejects ciphertexts relabelled onto another key', async () => {
  const box = new LocalEncryption({ keys: [NEW, OLD] });
  const sealed = await box.seal('secret', 'grant-1');
  expect(sealed.split('.').slice(0, 2)).toEqual(['v2', 'k2026']);
  expect(await box.open(sealed, 'grant-1')).toBe('secret');
  await expect(box.open(sealed.replace('.k2026.', '.k2025.'), 'grant-1')).rejects.toThrow();
  await expect(box.open(sealed, 'grant-2')).rejects.toThrow();
  expect(() => new LocalEncryption({ keys: [] })).toThrow();
  expect(() => new LocalEncryption({ keys: [NEW, NEW] })).toThrow(/unique/);
  expect(() => new LocalEncryption({ keys: [{ id: 'bad.id', secret: 'n'.repeat(32) }] })).toThrow(/URL-safe/);
});
