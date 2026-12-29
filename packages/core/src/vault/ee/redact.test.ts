import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { LocalEncryption } from './encryption';
import { createRedactor } from './redact';
import { CredentialSource } from './source';
import { HmacGrantSigner, Vault } from './index';

const SECRET = `canary/"q&s'<+é-55812`;
const HEADER_SECRET = 'canary/header+55812==';
const MARKER = '[vault:redacted]';
const encoder = new TextEncoder();

afterEach(() => vi.restoreAllMocks());

async function read(stream: ReadableStream<Uint8Array>) {
  return new Response(stream).text();
}
const chunks = (parts: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const part of parts) c.enqueue(part);
      c.close();
    },
  });

async function setup(credential: object, respond: (request: Request) => Response | Promise<Response>) {
  const db = new InMemoryStore();
  await db.init();
  const source = (id: string, value: string) =>
    new CredentialSource({
      id,
      hosts: ['api.test'],
      runtimes: { server: {} },
      authorize: async () => true,
      resolve: async () => ({ headers: { authorization: value } }),
    });
  const vault = new Vault({
    storage: (await db.getStore('vault'))!,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    sources: [source('basic', `Basic ${btoa(`ada:${HEADER_SECRET}`)}`), source('broken', `Bearer ${HEADER_SECRET}\nx`)],
  });
  const grant = await vault.grants.create({
    orgId: 'default',
    userId: 'u1',
    label: 'test',
    hosts: ['api.test'],
    credential,
  } as Parameters<Vault['grants']['create']>[0]);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => respond(new Request(input, init)));
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'u1' });
  return { vault, grant, client: vault.client({ requestContext, toolName: 'call' }).client };
}
const staticKey = { type: 'static', header: 'authorization', prefix: 'Bearer ', secret: HEADER_SECRET };

describe('response redaction', () => {
  it.each([
    ['raw', SECRET],
    ['JSON', JSON.stringify(SECRET)],
    ['a URL', encodeURIComponent(SECRET)],
    ['a form', new URLSearchParams({ p: SECRET }).toString()],
    ['HTML', SECRET.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')],
    ['base64', Buffer.from(SECRET).toString('base64')],
    ['base64url', Buffer.from(SECRET).toString('base64url')],
  ])('removes a secret echoed as %s, wherever the chunks split', async (_name, echoed) => {
    const bytes = encoder.encode(`before ${echoed} after`);
    const { body } = createRedactor([SECRET], {});
    for (let i = 0; i <= bytes.length; i++) {
      const text = await read(body(chunks([bytes.slice(0, i), bytes.slice(i)])));
      expect(text).toContain(MARKER);
      expect(text).toMatch(/^before .* after$/);
      expect(text).not.toContain('55812');
      expect(text).not.toContain(echoed);
    }
    expect(await read(body(chunks([...bytes].map(b => Uint8Array.of(b)))))).toContain(MARKER);
  });

  it('removes the longer of two overlapping secrets and keeps near misses', async () => {
    const { body } = createRedactor(['abcd', 'abcdefgh'], {});
    const input = 'ab abcdefgh abcdefg aabcd abc';
    const expected = `ab ${MARKER} ${MARKER}efg a${MARKER} abc`;
    expect(await read(body(chunks([encoder.encode(input)])))).toBe(expected);
    expect(await read(body(chunks([...encoder.encode(input)].map(b => Uint8Array.of(b)))))).toBe(expected);
  });

  it('passes other bytes through unchanged', async () => {
    const data = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256);
    const { body } = createRedactor([SECRET], {});
    const out = await new Response(body(chunks([data.slice(0, 33_333), data.slice(33_333)]))).arrayBuffer();
    expect(new Uint8Array(out)).toEqual(data);
  });

  it('does not wait for the end of a stream', async () => {
    const { client } = await setup(
      staticKey,
      () => new Response(new ReadableStream({ start: c => c.enqueue(encoder.encode('data: one\n\n')) })),
    );
    const reader = (await client.fetch('https://api.test/events')).body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: one\n\n');
    await reader.cancel();
  });
});

describe('ctx.vault.fetch with an API that echoes the credential', () => {
  it('scrubs the body, headers and status text', async () => {
    const { client } = await setup(staticKey, request => {
      const sent = request.headers.get('authorization')!;
      return Response.json(
        { sent, key: sent.slice(7) },
        {
          status: 400,
          statusText: `bad ${sent}`,
          headers: { 'x-echo': sent, location: `/?key=${encodeURIComponent(sent.slice(7))}` },
        },
      );
    });
    const res = await client.fetch('https://api.test/me');
    const all = `${res.statusText} ${JSON.stringify([...res.headers])} ${await res.text()}`;
    expect(res.status).toBe(400);
    expect(res.headers.get('x-echo')).toBe(MARKER);
    expect(all).not.toContain('55812');
  });

  it('scrubs values filled from references', async () => {
    const { client, grant } = await setup(
      { type: 'fields', values: { password: SECRET } },
      async request => new Response(await request.text()),
    );
    const res = await client.fetch('https://api.test/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: `{{vault:${grant.id}.password}}` }),
    });
    expect(await res.json()).toEqual({ password: MARKER });
  });

  it('scrubs the password inside a source’s Basic header', async () => {
    const { client } = await setup(
      { type: 'source', source: 'basic' },
      () => new Response(`password ${HEADER_SECRET}`),
    );
    expect(await (await client.fetch('https://api.test/me')).text()).toBe(`password ${MARKER}`);
  });

  it('scrubs a secret whose surrounding whitespace is dropped when sent', async () => {
    const { client } = await setup({ ...staticKey, secret: ` ${HEADER_SECRET}\t ` }, request => {
      const sent = request.headers.get('authorization')!;
      return new Response(`${sent} ${sent.trim().split(/\s+/)[1]}`);
    });
    expect(await (await client.fetch('https://api.test/me')).text()).not.toContain('55812');
  });

  it.each([
    ['Latin-1', btoa('ada:pässword-55812')],
    ['UTF-8', Buffer.from('ada:pässword-55812').toString('base64')],
  ])('scrubs a Basic password encoded as %s', async (_name, encoded) => {
    const { body } = createRedactor([], { authorization: `Basic ${encoded}` });
    expect(await read(body(chunks([encoder.encode('got pässword-55812')])))).toBe(`got ${MARKER}`);
  });

  it('drops the length of a body it may shorten or lengthen', async () => {
    const { vault } = await setup(staticKey, request => {
      const sent = request.headers.get('authorization')!;
      return new Response(sent, { headers: { 'content-encoding': 'identity', 'content-length': `${sent.length}` } });
    });
    const token = await vault.startSession({
      orgId: 'default',
      sessionId: 's',
      principal: { userId: 'u1' },
      target: { type: 'server', serverId: 's' },
    });
    const res = await vault.fetch({ token, request: new Request('https://api.test/me') });
    expect(res.headers.has('content-length')).toBe(false);
    expect(await res.text()).toBe(MARKER);
  });

  it('reads a body labelled identity', async () => {
    const { client } = await setup(
      staticKey,
      request =>
        new Response(`sent ${request.headers.get('authorization')}`, { headers: { 'content-encoding': 'identity' } }),
    );
    const res = await client.fetch('https://api.test/me');
    expect(res.status).toBe(200);
    expect(res.headers.has('content-encoding')).toBe(false);
    expect(await res.text()).toBe(`sent ${MARKER}`);
  });

  it('refuses gzip combined with identity, which fetch leaves compressed', async () => {
    const { client } = await setup(
      staticKey,
      request =>
        new Response(gzipSync(request.headers.get('authorization')!), {
          headers: { 'content-encoding': 'identity, gzip' },
        }),
    );
    expect((await client.fetch('https://api.test/me')).status).toBe(502);
  });

  it('refuses a body in an encoding it cannot read', async () => {
    const { client } = await setup(
      staticKey,
      request =>
        new Response(gzipSync(request.headers.get('authorization')!), { headers: { 'content-encoding': 'zstd' } }),
    );
    const res = await client.fetch('https://api.test/me');
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'vault: response encoding cannot be checked' });
  });

  it('keeps an invalid source header out of the error', async () => {
    const { client } = await setup({ type: 'source', source: 'broken' }, () => new Response('ok'));
    const error = await client.fetch('https://api.test/me').then(
      async res => new Error(await res.text()),
      (e: Error) => e,
    );
    expect(`${error.stack} ${String(error.cause)}`).not.toContain('55812');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('never repeats a static secret when its header is invalid', async () => {
    const error = await setup({ ...staticKey, secret: 'canary-55812\nrest' }, () => new Response('ok')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(String((error as Error).stack)).not.toContain('55812');
    expect((error as Error).cause).toBeUndefined();
  });

  it('never returns the raw secrets from check', async () => {
    const { vault } = await setup(staticKey, () => new Response('ok'));
    const token = await vault.startSession({
      orgId: 'default',
      sessionId: 's',
      principal: { userId: 'u1' },
      target: { type: 'server', serverId: 's' },
    });
    const decision = await vault.check({ token, request: { method: 'GET', url: new URL('https://api.test/me') } });
    expect(decision.ok).toBe(true);
    expect(decision).not.toHaveProperty('secrets');
    expect(decision).not.toHaveProperty('values');
  });
});
