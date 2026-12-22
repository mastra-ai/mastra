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

const caller = { orgId: 'o', principal: { userId: 'u', agentId: 'a' } } as const;
const ask = {
  label: 'Acme login',
  hosts: ['api.acme.test', 'auth.acme.test'],
  fields: [{ name: 'username', secret: false }, { name: 'password' }],
};
const values = { username: 'octo', password: 'hunter2-secret' };

describe('Vault credential requests', () => {
  it('turns a submission into a grant delegated to the asking agent, once', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    expect(req).toMatchObject({ status: 'pending', userId: 'u', agentId: 'a' });

    const done = await vault.requests.submit({ id: req.id, userId: 'u', values, hosts: ['api.acme.test'] });
    expect(done).toMatchObject({ status: 'fulfilled', hosts: ['api.acme.test'] });
    expect(JSON.stringify(done)).not.toContain('hunter2');

    const [grant] = await vault.grants.list({ orgId: 'o', userId: 'u' });
    expect(grant).toMatchObject({ id: done.grantId, delegateAgentId: 'a', hosts: ['api.acme.test'] });
    expect(grant!.credential).toMatchObject({ type: 'fields', fields: ['username', 'password'] });

    await expect(vault.requests.submit({ id: req.id, userId: 'u', values })).rejects.toThrow('no longer open');
  });

  it('sends a requested key in its header without a reference', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, {
      label: 'GitHub token',
      hosts: ['api.github.test'],
      fields: [{ name: 'token' }],
      header: 'Authorization',
      format: 'Bearer {{token}}',
    });
    await vault.requests.submit({ id: req.id, userId: 'u', values: { token: 'ghp-secret' } });
    const token = await vault.startSession({
      orgId: 'o',
      sessionId: 's',
      principal: caller.principal,
      target: { type: 'server', serverId: 's' },
      ttlMs: 60_000,
    });
    const check = (url: string) => vault.check({ token, request: { method: 'GET', url: new URL(url) } });
    expect(await check('https://api.github.test/issues')).toMatchObject({
      ok: true,
      headers: { Authorization: 'Bearer ghp-secret' },
    });
    expect(await check('https://evil.test/')).toMatchObject({ ok: false, rejection: 'no_credential' });
  });

  it.each([
    [{ header: 'Authorization' }, 'both header and format'],
    [{ header: 'Authorization', format: 'Bearer {{other}}' }, 'requested fields'],
    [{ header: 'Authorization', format: 'Bearer' }, 'requested fields'],
    [{ header: 'bad header', format: '{{password}}' }, 'valid HTTP header'],
  ])('refuses the header format %j before asking the user', async (extra, message) => {
    const vault = await setup();
    await expect(vault.requests.create(caller, { ...ask, ...extra })).rejects.toThrow(message);
  });

  it('hides requests from other users', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    expect(await vault.requests.get({ id: req.id, userId: 'mallory' })).toBeNull();
    await expect(vault.requests.submit({ id: req.id, userId: 'mallory', values })).rejects.toThrow('not found');
  });

  it('refuses agent-only callers', async () => {
    const vault = await setup();
    await expect(vault.requests.create({ orgId: 'o', principal: { agentId: 'a' } }, ask)).rejects.toThrow(
      'signed-in user',
    );
  });

  it('never lets the user widen hosts or change fields', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    await expect(vault.requests.submit({ id: req.id, userId: 'u', values, hosts: ['evil.test'] })).rejects.toThrow(
      'not requested',
    );
    await expect(vault.requests.submit({ id: req.id, userId: 'u', values: { ...values, extra: 'x' } })).rejects.toThrow(
      'exactly these fields',
    );
    expect((await vault.requests.get({ id: req.id, userId: 'u' }))!.status).toBe('pending');
  });

  it('allows only one of two concurrent submits', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    const results = await Promise.allSettled([
      vault.requests.submit({ id: req.id, userId: 'u', values }),
      vault.requests.submit({ id: req.id, userId: 'u', values }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(1);
  });

  it.each([
    ['broad wildcard', { hosts: ['*.com'] }],
    ['no hosts', { hosts: [] }],
    ['bad field name', { fields: [{ name: 'a-b' }] }],
    ['duplicate field', { fields: [{ name: 'a' }, { name: 'a' }] }],
  ])('rejects %s', async (_n, patch) => {
    const vault = await setup();
    await expect(vault.requests.create(caller, { ...ask, ...patch })).rejects.toThrow();
  });

  it('caps open requests per user and expires stale ones', async () => {
    const vault = await setup();
    for (let i = 0; i < 5; i++) await vault.requests.create(caller, ask);
    await expect(vault.requests.create(caller, ask)).rejects.toThrow('Too many');

    const short = await (await setup()).requests;
    const req = await short.create(caller, { ...ask, ttlMs: 1 });
    await new Promise(r => setTimeout(r, 5));
    await expect(short.submit({ id: req.id, userId: 'u', values })).rejects.toThrow('expired');
  });

  it('replaces a rejected credential when the user submits a new one', async () => {
    const vault = await setup();
    const key = {
      label: 'Key',
      hosts: ['api.acme.test'],
      fields: [{ name: 'token' }],
      header: 'Authorization',
      format: 'Bearer {{token}}',
    };
    const answer = async (token: string) => {
      const req = await vault.requests.create(caller, key);
      return vault.requests.submit({ id: req.id, userId: 'u', values: { token } });
    };
    await answer('wrong');
    await expect(answer('bad\nvalue')).rejects.toThrow('valid HTTP header');
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(1);

    const second = await answer('right');
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([second.grantId]);
    const token = await vault.startSession({
      orgId: 'o',
      sessionId: 's',
      principal: caller.principal,
      target: { type: 'server', serverId: 's' },
      ttlMs: 60_000,
    });
    expect(
      await vault.check({ token, request: { method: 'GET', url: new URL('https://api.acme.test/') } }),
    ).toMatchObject({ ok: true, headers: { Authorization: 'Bearer right' } });
  });

  it('does not replace a grant the user set up another way', async () => {
    const vault = await setup();
    const kept = await vault.grants.create({
      orgId: 'o',
      userId: 'u',
      delegateAgentId: 'a',
      label: 'Manual key',
      hosts: ['api.acme.test'],
      credential: { type: 'static', secret: 'manual' },
    });
    const req = await vault.requests.create(caller, ask);
    await expect(vault.requests.submit({ id: req.id, userId: 'u', values })).rejects.toThrow('already exists');
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([kept.id]);
  });

  it('declines without creating a grant', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    expect((await vault.requests.decline({ id: req.id, userId: 'u' })).status).toBe('declined');
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(0);
  });
});
