import { beforeEach, describe, expect, it } from 'vitest';
import { HmacGrantSigner, InMemoryVaultStore, Vault } from '.';
import type { VaultAuditRecord } from '.';

const KEY_A = { id: 'a', secret: 'a'.repeat(32) };
const KEY_B = { id: 'b', secret: 'b'.repeat(32) };

describe('Vault', () => {
  let store: InMemoryVaultStore;
  let upstream: Request[];
  let audits: VaultAuditRecord[];
  let vault: Vault;

  const make = (keys = [KEY_A]) =>
    new Vault({
      store,
      signer: new HmacGrantSigner(keys),
      allowedHosts: ['api.github.com'],
      onAudit: r => audits.push(r),
      fetch: async (input, init) => {
        upstream.push(new Request(input, init));
        return new Response('{"ok":true}', { status: 200, headers: { 'set-cookie': 'x=1', 'x-ratelimit': '9' } });
      },
    });

  beforeEach(() => {
    store = new InMemoryVaultStore();
    upstream = [];
    audits = [];
    store.setSession({
      sessionId: 's1',
      orgId: 'org1',
      user: { kind: 'user', id: 'u1' },
      agent: { kind: 'agent', id: 'reviewer' },
      active: true,
    });
    vault = make();
  });

  const call = (token: string | null, url = 'https://api.github.com/user', headers: HeadersInit = {}) =>
    vault.fetch(token, new Request(url, { headers }));

  it('attaches the credential upstream without the caller ever seeing it', async () => {
    await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'org1',
      label: 'gh',
      hosts: ['api.github.com'],
      prefix: 'Bearer ',
      secret: 'ghp_user',
    });
    const token = await vault.mintToken('s1');
    expect(token).not.toContain('ghp_user');

    const res = await call(token, undefined, { authorization: 'Bearer placeholder', cookie: 'c=1', accept: 'x' });

    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('x-ratelimit')).toBe('9');
    expect(upstream[0]!.headers.get('authorization')).toBe('Bearer ghp_user');
    expect(upstream[0]!.headers.get('cookie')).toBeNull();
    expect(upstream[0]!.headers.get('accept')).toBe('x');
    expect(audits).toEqual([expect.objectContaining({ sessionId: 's1', status: 200, path: '/user' })]);
  });

  it("prefers the agent's own grant over its user's", async () => {
    await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'org1',
      label: 'u',
      hosts: ['api.github.com'],
      secret: 'user',
    });
    const agentGrant = await store.addGrant({
      owner: { kind: 'agent', id: 'reviewer' },
      orgId: 'org1',
      label: 'a',
      hosts: ['api.github.com'],
      secret: 'agent',
    });
    await call(await vault.mintToken('s1'));
    expect(upstream[0]!.headers.get('authorization')).toBe('agent');
    expect(audits[0]!.grantId).toBe(agentGrant.id);
  });

  it('revocation and session end take effect on the next request with the same token', async () => {
    const g = await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'org1',
      label: 'u',
      hosts: ['api.github.com'],
      secret: 's',
    });
    const token = await vault.mintToken('s1');
    expect((await call(token)).status).toBe(200);

    await store.revokeGrant({ kind: 'user', id: 'u1' }, 'org1', g.id);
    expect((await call(token)).status).toBe(403);

    await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'org1',
      label: 'u',
      hosts: ['api.github.com'],
      secret: 's',
    });
    store.setSession({ sessionId: 's1', orgId: 'org1', user: { kind: 'user', id: 'u1' }, active: false });
    expect(await (await call(token)).json()).toEqual({ error: 'vault: inactive' });
    expect(upstream).toHaveLength(1);
  });

  it('refuses tokens, hosts and orgs it should not serve', async () => {
    await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'other',
      label: 'u',
      hosts: ['api.github.com'],
      secret: 's',
    });
    const token = await vault.mintToken('s1');
    const [v, kid, , mac] = token.split('.');
    const forged = [v, kid, btoa('{"sid":"s2"}').replace(/=+$/, ''), mac].join('.');

    expect((await call(null)).status).toBe(401);
    expect((await call(forged)).status).toBe(401);
    expect((await call(token, 'https://evil.example/user')).status).toBe(403);
    expect((await call(token, 'http://api.github.com/user')).status).toBe(403);
    expect((await call(token)).status).toBe(403); // grant lives in another org
    expect(upstream).toHaveLength(0);
    expect(audits.map(a => a.rejection)).toEqual([
      'missing_token',
      'bad_signature',
      'host_not_allowed',
      'host_not_allowed',
      'no_credential',
    ]);
  });

  it('rotates keys: old tokens verify while the key is kept, fail once it is dropped', async () => {
    await store.addGrant({
      owner: { kind: 'user', id: 'u1' },
      orgId: 'org1',
      label: 'u',
      hosts: ['api.github.com'],
      secret: 's',
    });
    const oldToken = await make([KEY_A]).mintToken('s1');
    vault = make([KEY_B, KEY_A]);
    expect((await call(oldToken)).status).toBe(200);
    vault = make([KEY_B]);
    expect((await call(oldToken)).status).toBe(401);
  });
});
