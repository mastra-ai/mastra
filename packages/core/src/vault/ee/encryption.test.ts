import { expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { Vault, HmacGrantSigner } from './index';
import type { VaultEncryption } from './index';

const scope = { orgId: 'org', projectId: 'project', environmentId: 'prod' };
const request = { method: 'GET', url: new URL('https://api.example.com/user') };

/** Stand-in for a remote KMS: keeps plaintext out of storage and checks the row binding. */
function fakeKms() {
  const sealed = new Map<string, { plaintext: string; aad: string }>();
  let allowed = true;
  const encryption: VaultEncryption = {
    async seal(plaintext, aad) {
      const handle = `kms:${sealed.size}`;
      sealed.set(handle, { plaintext, aad });
      return handle;
    },
    async open(handle, aad) {
      if (!allowed) throw new Error('kms: permission denied');
      const entry = sealed.get(handle);
      if (!entry || entry.aad !== aad) throw new Error('kms: bad ciphertext');
      return entry.plaintext;
    },
  };
  return { encryption, deny: () => (allowed = false) };
}

async function setup(encryption: VaultEncryption) {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  const signer = new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]);
  const vault = new Vault({ storage, signer, encryption, allowedHosts: ['api.example.com'] });
  const grant = await vault.grants.create({
    ...scope,
    userId: 'alice',
    hosts: ['api.example.com'],
    label: 'api',
    credential: { type: 'static', secret: 'kms-sealed-secret' },
  });
  const check = async () =>
    vault.check({
      token: await vault.startSession({
        ...scope,
        sessionId: crypto.randomUUID(),
        principal: { userId: 'alice' },
        target: { type: 'server', serverId: 'api' },
      }),
      request,
    });
  return { storage, grant, check };
}

it('seals and opens grant secrets through a custom encryption provider', async () => {
  const kms = fakeKms();
  const { storage, grant, check } = await setup(kms.encryption);
  const row = await storage.listActiveGrants({ ...scope, ownerKind: 'user', ownerId: 'alice' });
  expect(JSON.stringify(row)).not.toContain('kms-sealed-secret');
  const decision = await check();
  expect(decision).toMatchObject({ ok: true });
  expect(JSON.stringify(decision)).toContain('kms-sealed-secret');
});

it('fails closed when the provider refuses to decrypt', async () => {
  const kms = fakeKms();
  const { check } = await setup(kms.encryption);
  kms.deny();
  await expect(check().then(d => d.ok)).resolves.not.toBe(true);
});

it('rejects configuring both encryption and encryptionKey', async () => {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  expect(
    () =>
      new Vault({
        storage,
        encryption: fakeKms().encryption,
        encryptionKey: 'k'.repeat(32),
      }),
  ).toThrow(/either encryption or encryptionKey/);
});
