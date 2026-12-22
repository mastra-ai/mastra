import { describe, expect, it } from 'vitest';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault } from './index';

async function store() {
  const db = new InMemoryStore();
  await db.init();
  return (await db.getStore('vault'))!;
}

async function setup(storage?: Awaited<ReturnType<typeof store>>, orgId = 'o') {
  return new Vault({
    orgId,
    storage: storage ?? (await store()),
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
  });
}

const as = (id: string) => {
  const rc = new RequestContext();
  rc.set(MASTRA_NORMALIZED_USER_KEY, { id });
  return rc;
};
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
    expect(req).toMatchObject({ userId: 'u', agentId: 'a' });

    const done = await vault.requests.submit({
      ticket: req.ticket,
      requestContext: as('u'),
      values,
      hosts: ['api.acme.test'],
    });
    expect(done).toMatchObject({ id: req.id, hosts: ['api.acme.test'] });
    expect(JSON.stringify(done)).not.toContain('hunter2');

    const [grant] = await vault.grants.list({ orgId: 'o', userId: 'u' });
    expect(grant).toMatchObject({ id: done.id, delegateAgentId: 'a', hosts: ['api.acme.test'] });
    expect(grant!.credential).toMatchObject({ type: 'fields', fields: ['username', 'password'] });

    await expect(vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values })).rejects.toThrow(
      'already answered',
    );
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
    await vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values: { token: 'ghp-secret' } });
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

  it('works on another server that shares the store and signer', async () => {
    const storage = await store();
    const req = await (await setup(storage)).requests.create(caller, ask);
    const other = await setup(storage);
    const grant = await other.requests.submit({ ticket: req.ticket, requestContext: as('u'), values });
    expect((await (await setup(storage)).requests.answer(req))?.id).toBe(grant.id);
  });

  it('only accepts a ticket from the user and org it was made for', async () => {
    const storage = await store();
    const vault = await setup(storage);
    const { ticket } = await vault.requests.create(caller, ask);
    const mallory = { ...caller, principal: { userId: 'mallory', agentId: 'a' } };
    expect(await vault.requests.open({ ticket, caller: mallory })).toBeNull();
    for (const requestContext of [as('mallory'), new RequestContext(), undefined])
      await expect(vault.requests.submit({ ticket, requestContext, values })).rejects.toThrow('not found');
    const otherOrg = await setup(storage, 'o2');
    await expect(otherOrg.requests.submit({ ticket, requestContext: as('u'), values })).rejects.toThrow('not found');
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(0);
  });

  it('refuses an edited ticket and other tokens signed with the same key', async () => {
    const vault = await setup();
    const { ticket } = await vault.requests.create(caller, ask);
    const [kid, payload, mac] = ticket.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const edited = Buffer.from(JSON.stringify({ ...claims, hosts: ['evil.test'] })).toString('base64url');
    const session = await vault.startSession({
      orgId: 'o',
      sessionId: 's',
      principal: caller.principal,
      target: { type: 'server', serverId: 's' },
      ttlMs: 60_000,
    });
    for (const bad of [`${kid}.${edited}.${mac}`, session, session.split('.').slice(1).join('.'), '', 'a.b.c'])
      await expect(vault.requests.submit({ ticket: bad, requestContext: as('u'), values })).rejects.toThrow(
        'not found',
      );
  });

  it('cannot replay a used ticket, before or after its grant is replaced', async () => {
    const vault = await setup();
    const first = await vault.requests.create(caller, ask);
    await vault.requests.submit({ ticket: first.ticket, requestContext: as('u'), values });
    const second = await vault.requests.create(caller, ask);
    const live = await vault.requests.submit({ ticket: second.ticket, requestContext: as('u'), values });
    await expect(vault.requests.submit({ ticket: first.ticket, requestContext: as('u'), values })).rejects.toThrow();
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([live.id]);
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
    await expect(
      vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values, hosts: ['evil.test'] }),
    ).rejects.toThrow('not requested');
    await expect(
      vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values: { ...values, extra: 'x' } }),
    ).rejects.toThrow('exactly these fields');
    expect(await vault.requests.answer(req)).toBeNull();
  });

  it('allows only one of two concurrent submits', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, ask);
    const results = await Promise.allSettled([
      vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values }),
      vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values }),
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

  it('expires', async () => {
    const vault = await setup();
    const req = await vault.requests.create(caller, { ...ask, ttlMs: 1 });
    await new Promise(r => setTimeout(r, 5));
    await expect(vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values })).rejects.toThrow(
      'expired',
    );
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
      return vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values: { token } });
    };
    await answer('wrong');
    await expect(answer('bad\nvalue')).rejects.toThrow('valid HTTP header');
    expect(await vault.grants.list({ orgId: 'o', userId: 'u' })).toHaveLength(1);

    const second = await answer('right');
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([second.id]);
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

  it.each([
    ['a wildcard', ['*.acme.test'], ['api.acme.test']],
    ['a second host', ['api.acme.test', 'billing.acme.test'], ['api.acme.test']],
  ])('does not replace a grant that reaches further through %s', async (_name, wide, narrow) => {
    const vault = await setup();
    const answer = async (hosts: string[]) => {
      const req = await vault.requests.create(caller, { ...ask, hosts });
      return vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values });
    };
    const kept = await answer(wide);
    await expect(answer(narrow)).rejects.toThrow('already exists');
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([kept.id]);

    const wider = await answer(['*.acme.test']);
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([wider.id]);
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
    await expect(vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values })).rejects.toThrow(
      'already exists',
    );
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([kept.id]);
  });

  it.each(['before', 'after'])('keeps one credential when two replacements race, %s both insert', async when => {
    const storage = await store();
    const vault = await setup(storage);
    const answer = async (password: string) => {
      const req = await vault.requests.create(caller, ask);
      return vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values: { ...values, password } });
    };
    const old = await answer('old');
    // Hold the first two reads (pre-insert) or the next two (post-insert) until both answers get there.
    const list = storage.listActiveGrants.bind(storage);
    const held = when === 'before' ? [1, 2] : [3, 4];
    let calls = 0;
    let release!: () => void;
    const both = new Promise<void>(r => (release = r));
    storage.listActiveGrants = async key => {
      const call = ++calls;
      const rows = when === 'before' ? await list(key) : undefined;
      if (call === held[1]) release();
      if (held.includes(call)) await both;
      return rows ?? list(key);
    };
    const results = await Promise.allSettled([answer('one'), answer('two')]);
    storage.listActiveGrants = list;
    const won = results.flatMap(r => (r.status === 'fulfilled' ? [r.value.id] : []));
    const live = (await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id);
    expect(live).toHaveLength(1);
    expect(live).not.toContain(old.id);
    expect(won).toContain(live[0]);
  });

  it.each(['re-read', 'revoke'])('keeps the old credential when the %s fails', async step => {
    const storage = await store();
    const vault = await setup(storage);
    const answer = async () => {
      const req = await vault.requests.create(caller, ask);
      return vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values });
    };
    const old = await answer();
    const list = storage.listActiveGrants.bind(storage);
    const revoke = storage.revokeGrant.bind(storage);
    let reads = 0;
    storage.listActiveGrants = async key => {
      if (step === 're-read' && ++reads === 2) throw new Error('storage down');
      return list(key);
    };
    storage.revokeGrant = async input => {
      if (step === 'revoke' && input.id === old.id) throw new Error('storage down');
      return revoke(input);
    };
    await expect(answer()).rejects.toThrow('Could not store the credential');
    storage.listActiveGrants = list;
    storage.revokeGrant = revoke;
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([old.id]);
    const next = await answer();
    expect((await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id)).toEqual([next.id]);
  });

  it('leaves every host with a credential when only some old grants could be revoked', async () => {
    const storage = await store();
    const vault = await setup(storage);
    const answer = async (hosts: string[]) => {
      const req = await vault.requests.create(caller, { ...ask, hosts });
      return vault.requests.submit({ ticket: req.ticket, requestContext: as('u'), values });
    };
    const live = async () => (await vault.grants.list({ orgId: 'o', userId: 'u' })).map(g => g.id);
    await answer(['a.acme.test']);
    await answer(['b.acme.test']);
    const revoke = storage.revokeGrant.bind(storage);
    let calls = 0;
    storage.revokeGrant = async input => {
      if (++calls === 2) throw new Error('storage down');
      return revoke(input);
    };
    // The new credential was kept, so its request counts as answered.
    await expect(answer(['a.acme.test', 'b.acme.test'])).rejects.toThrow('already answered');
    storage.revokeGrant = revoke;
    const hosts = (await vault.grants.list({ orgId: 'o', userId: 'u' })).flatMap(g => g.hosts);
    expect(hosts).toEqual(expect.arrayContaining(['a.acme.test', 'b.acme.test']));
    const next = await answer(['a.acme.test', 'b.acme.test']);
    expect(await live()).toEqual([next.id]);
  });
});
