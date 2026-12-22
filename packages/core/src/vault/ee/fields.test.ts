import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault } from './index';

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const storage = (await db.getStore('vault'))!;
  return new Vault({
    storage,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
}

const values = { username: 'octo', password: 'hunter2-secret' };

async function session(vault: Vault) {
  const sessionId = crypto.randomUUID();
  const token = await vault.startSession({
    orgId: 'o',
    sessionId,
    principal: { userId: 'u' },
    target: { type: 'server', serverId: 's' },
    ttlMs: 60_000,
  });
  return (url: string) => vault.check({ token, request: { method: 'GET', url: new URL(url) } });
}

describe('field Vault grants', () => {
  it('stores field names only and fills the header format on use', async () => {
    const vault = await setup();
    const grant = await vault.grants.create({
      orgId: 'o',
      userId: 'u',
      label: 'login',
      hosts: ['api.test'],
      credential: { type: 'fields', values, header: 'authorization', format: 'Basic {{username}}:{{password}}' },
    });
    expect(grant.credential).toEqual({
      type: 'fields',
      fields: ['username', 'password'],
      header: 'authorization',
      format: 'Basic {{username}}:{{password}}',
    });
    expect(JSON.stringify(await vault.grants.list({ orgId: 'o', userId: 'u' }))).not.toContain('hunter2');
    const check = await session(vault);
    expect(await check('https://api.test/x')).toMatchObject({
      ok: true,
      headers: { authorization: 'Basic octo:hunter2-secret' },
    });
  });

  it('gives fetch no credential when the grant has no header format', async () => {
    const vault = await setup();
    await vault.grants.create({
      orgId: 'o',
      userId: 'u',
      label: 'login',
      hosts: ['api.test'],
      credential: { type: 'fields', values },
    });
    const check = await session(vault);
    expect(await check('https://api.test/x')).toMatchObject({ ok: false, rejection: 'no_credential' });
  });

  it.each([
    ['no fields', { values: {} }, '1 to 10 fields'],
    ['bad name', { values: { 'bad-name': 'v' } }, 'Invalid Vault field name'],
    ['empty value', { values: { a: '' } }, 'non-empty string'],
    ['header without format', { values, header: 'x-auth' }, 'both header and format'],
    ['unknown placeholder', { values, header: 'x-auth', format: '{{token}}' }, 'unknown fields: token'],
    ['no placeholder', { values, header: 'x-auth', format: 'static' }, 'at least one'],
    ['invalid header value', { values: { a: 'line\nbreak-secret' }, header: 'x', format: '{{a}}' }, 'not a valid'],
  ])('rejects %s without echoing values', async (_name, credential, message) => {
    const vault = await setup();
    const create = vault.grants.create({
      orgId: 'o',
      userId: 'u',
      label: 'login',
      hosts: ['api.test'],
      credential: { type: 'fields', ...credential } as any,
    });
    await expect(create).rejects.toThrow(message);
    await create.catch((err: Error) => {
      expect(err.message).not.toContain('hunter2');
      expect(err.message).not.toContain('break-secret');
    });
  });
});

it('never repeats a static secret when its header is invalid', async () => {
  const vault = await setup();
  const error = await vault.grants
    .create({
      orgId: 'o',
      userId: 'u',
      label: 'key',
      hosts: ['api.test'],
      credential: { type: 'static', secret: 'CANARY-secret\nrest' },
    })
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TypeError);
  expect(String((error as Error).stack)).not.toContain('CANARY');
  expect((error as Error).cause).toBeUndefined();
});
