import { afterEach, describe, expect, it, vi } from 'vitest';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault } from './index';
import type { VaultAuditRecord } from './index';

// Characters that need escaping in JSON and in forms.
const PASSWORD = 'p"a\\s&s=1+é';
const json = { 'content-type': 'application/json' };

afterEach(() => vi.restoreAllMocks());

async function setup(password = PASSWORD) {
  const db = new InMemoryStore();
  await db.init();
  const events: VaultAuditRecord[] = [];
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    onAudit: event => void events.push(event),
  });
  const grant = (host: string) =>
    vault.grants.create({
      orgId: 'default',
      userId: 'u1',
      delegateAgentId: 'helper',
      label: host,
      hosts: [host],
      credential: { type: 'fields', values: { username: 'ada', password } },
    } as Parameters<Vault['grants']['create']>[0]);
  const acme = await grant('api.acme.com');
  const other = await grant('api.other.com');
  const sent: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    sent.push(request);
    return new Response('ok', { headers: { 'x-login': request.headers.get('x-login') ?? '' } });
  });
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'u1' });
  const { client } = vault.client({ requestContext, agentId: 'helper', toolName: 'login' });
  return { vault, client, acme, other, sent, events };
}
const ref = (id: string, field = 'password') => `{{vault:${id}.${field}}}`;

describe('Vault references in ctx.vault.fetch', () => {
  it('fills a JSON body and escapes the value', async () => {
    const { client, acme, sent, events } = await setup();
    const res = await client.fetch('https://api.acme.com/login', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ user: ref(acme.id, 'username'), pass: ref(acme.id) }),
    });
    expect(res.status).toBe(200);
    expect(await sent[0]!.json()).toEqual({ user: 'ada', pass: PASSWORD });
    expect(JSON.stringify(events)).not.toContain(JSON.stringify(PASSWORD).slice(1, -1));
  });

  it('fills a form body and escapes the value', async () => {
    const { client, acme, sent } = await setup();
    await client.fetch('https://api.acme.com/login', {
      method: 'POST',
      body: new URLSearchParams({ user: 'ada', pass: ref(acme.id) }),
    });
    expect([...new URLSearchParams(await sent[0]!.text())]).toEqual([
      ['user', 'ada'],
      ['pass', PASSWORD],
    ]);
  });

  it('fills references in form field names', async () => {
    const { client, acme, sent } = await setup();
    await client.fetch('https://api.acme.com/login', {
      method: 'POST',
      body: new URLSearchParams([[ref(acme.id, 'username'), ref(acme.id)]]),
    });
    expect([...new URLSearchParams(await sent[0]!.text())]).toEqual([['ada', PASSWORD]]);
  });

  it('fills a header named __proto__', async () => {
    const { client, acme, sent } = await setup('plain-secret');
    await client.fetch('https://api.acme.com/me', { headers: [['__proto__', ref(acme.id)]] });
    expect(sent[0]!.headers.get('__proto__')).toBe('plain-secret');
  });

  it('fills headers, including authorization, and drops them from the response', async () => {
    const { client, acme, sent } = await setup('plain-secret');
    const res = await client.fetch('https://api.acme.com/me', {
      headers: { authorization: `Bearer ${ref(acme.id)}`, 'x-login': ref(acme.id) },
    });
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer plain-secret');
    expect(sent[0]!.headers.get('x-login')).toBe('plain-secret');
    expect(res.headers.get('x-login')).toBeNull();
  });

  it.each([
    ["another host's grant", (_a: string, o: string) => ({ body: JSON.stringify({ p: ref(o) }), headers: json })],
    [
      "another host's grant in a form field name",
      (a: string, o: string) => ({ body: new URLSearchParams([[ref(o), ref(a)]]) }),
    ],
    ['an unknown field', (a: string) => ({ body: JSON.stringify({ p: ref(a, 'token') }), headers: json })],
    ['an unsupported body type', (a: string) => ({ body: ref(a), headers: { 'content-type': 'text/plain' } })],
  ])('refuses %s and sends nothing', async (_name, init) => {
    const { client, acme, other, sent, events } = await setup();
    const res = await client.fetch('https://api.acme.com/login', { method: 'POST', ...init(acme.id, other.id) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'vault: reference_not_allowed' });
    expect(sent).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ rejection: 'reference_not_allowed', context: { toolName: 'login' } });
  });

  it.each([
    ['cookie', {}],
    ['proxy-authorization', {}],
    ['accept-encoding', {}],
    ['x-login', { connection: 'x-login' }],
  ])('refuses a reference in %s, which is not sent upstream', async (name, extra) => {
    const { client, acme, sent, events } = await setup('plain-secret');
    const res = await client.fetch('https://api.acme.com/me', { headers: { ...extra, [name]: ref(acme.id) } });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'vault: reference_not_allowed' });
    expect(sent).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ rejection: 'reference_not_allowed' });
  });

  it('refuses a reference in the URL', async () => {
    const { client, acme, sent } = await setup();
    const res = await client.fetch(`https://api.acme.com/login?p=${encodeURIComponent(ref(acme.id))}`);
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('refuses a value that is invalid in a header without echoing it', async () => {
    const { client, acme, sent } = await setup('line\nbreak-secret');
    const res = await client.fetch('https://api.acme.com/me', { headers: { 'x-login': ref(acme.id) } });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain('break-secret');
    expect(sent).toHaveLength(0);
  });

  it('refuses a revoked grant', async () => {
    const { vault, client, acme, sent } = await setup();
    await vault.grants.revoke({ orgId: 'default', userId: 'u1', grantId: acme.id });
    const res = await client.fetch('https://api.acme.com/login', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ p: ref(acme.id) }),
    });
    expect(res.status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('leaves references literal outside tool calls and never returns values from check', async () => {
    const { vault, acme, sent } = await setup();
    await vault.grants.create({
      orgId: 'default',
      userId: 'u1',
      label: 'static',
      hosts: ['api.static.com'],
      credential: { type: 'static', header: 'x-key', secret: 'k' },
    });
    const session = async (principal: { userId: string; agentId?: string }) =>
      vault.startSession({
        orgId: 'default',
        sessionId: crypto.randomUUID(),
        principal,
        target: { type: 'server', serverId: 's' },
        ttlMs: 60_000,
      });
    const body = JSON.stringify({ p: ref(acme.id) });
    await vault.fetch({
      token: await session({ userId: 'u1' }),
      request: new Request('https://api.static.com/x', { method: 'POST', headers: json, body }),
    });
    expect(await sent[0]!.text()).toBe(body);
    const decision = await vault.check({
      token: await session({ userId: 'u1', agentId: 'helper' }),
      request: { method: 'GET', url: new URL('https://api.acme.com/x') },
    });
    expect(decision).toMatchObject({ ok: false, rejection: 'no_credential' });
  });
});
