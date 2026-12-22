import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../mastra';
import { MASTRA_NORMALIZED_USER_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { LocalEncryption } from './encryption';
import { HmacGrantSigner, Vault, VaultUnavailableError } from './index';
import type { VaultAuditRecord, VaultClient } from './index';

const SECRET = 'Bearer tool-secret-4471';
let server: Server;
const base = 'https://api.test';
const seen: (string | undefined)[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers['x-api-key'] as string | undefined);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const port = address.port;
  // Vault only allows default ports; route the approved host to the loopback listener at the transport boundary.
  const transport = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== base) throw new Error(`Unexpected origin ${url.origin}`);
    return transport(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
  server.close();
});

async function setup() {
  const db = new InMemoryStore();
  await db.init();
  const events: VaultAuditRecord[] = [];
  const storage = (await db.getStore('vault'))!;
  const vault = new Vault({
    storage,
    encryption: new LocalEncryption({ keys: [{ id: 'test', secret: 'e'.repeat(32) }] }),
    signer: new HmacGrantSigner([{ id: 'test', secret: 'x'.repeat(32) }]),
    onAudit: event => void events.push(event),
  });
  const mastra = new Mastra({ vault, logger: false });
  const grant = (owner: { userId: string; delegateAgentId?: string } | { agentId: string }, orgId = 'default') =>
    vault.grants.create({
      orgId,
      ...owner,
      label: 'test',
      hosts: ['api.test'],
      credential: { type: 'static', header: 'x-api-key', secret: SECRET },
    } as Parameters<Vault['grants']['create']>[0]);
  let captured: VaultClient | undefined;
  const tool = createTool({
    id: 'call-api',
    description: 'Calls the API',
    execute: async (_input, ctx) => {
      captured = ctx.vault;
      const res = await ctx.vault!.fetch(`${base}/data`);
      return { status: res.status, body: await res.text() };
    },
  });
  const run = (opts: { userId?: string; agentId?: string; mastra?: Mastra } = {}) => {
    const requestContext = new RequestContext();
    if (opts.userId) requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: opts.userId });
    return tool.execute!({}, {
      mastra: opts.mastra ?? mastra,
      requestContext,
      ...(opts.agentId && { agent: { agentId: opts.agentId, toolCallId: 't', messages: [], runId: 'run-1' } }),
    } as any);
  };
  return { vault, storage, mastra, grant, run, events, captured: () => captured };
}

describe('ctx.vault.fetch', () => {
  it('attaches the grant credential without exposing it to the tool', async () => {
    const { grant, run, events } = await setup();
    await grant({ userId: 'u1' });
    seen.length = 0;
    const result = await run({ userId: 'u1' });
    expect(result).toEqual({ status: 200, body: '{"ok":true}' });
    expect(seen).toEqual([SECRET]);
    expect(JSON.stringify(result)).not.toContain('tool-secret');
    expect(events.find(e => e.phase === 'result')).toMatchObject({ status: 200, context: { toolName: 'call-api' } });
  });

  it('ends the session when the tool call finishes', async () => {
    const { grant, run, captured } = await setup();
    await grant({ userId: 'u1' });
    await run({ userId: 'u1' });
    await expect(captured()!.fetch(`${base}/data`)).rejects.toThrow('has ended');
  });

  it('ends the session even when the tool throws', async () => {
    const { vault, grant } = await setup();
    await grant({ userId: 'u1' });
    let sessionToken: string | undefined;
    const original = vault.startSession.bind(vault);
    vault.startSession = async input => (sessionToken = await original(input));
    const failing = createTool({
      id: 'fails',
      description: 'Fails after a call',
      execute: async (_input, ctx) => {
        await ctx.vault!.fetch(`${base}/data`);
        throw new Error('boom');
      },
    });
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_NORMALIZED_USER_KEY, { id: 'u1' });
    await expect(
      failing.execute!({}, { mastra: new Mastra({ vault, logger: false }), requestContext } as any),
    ).rejects.toThrow('boom');
    expect(
      await vault.check({ token: sessionToken, request: { method: 'GET', url: new URL(`${base}/data`) } }),
    ).toMatchObject({ ok: false, rejection: 'inactive', detail: 'tool_call_finished' });
  });

  it('ignores a user id sent in the request body', async () => {
    const { grant, mastra } = await setup();
    await grant({ userId: 'victim' });
    seen.length = 0;
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'victim' });
    const probe = createTool({
      id: 'probe',
      description: 'Calls the API',
      execute: async (_input, ctx) => ctx.vault!.fetch(`${base}/data`).then(r => r.status),
    });
    await expect(probe.execute!({}, { mastra, requestContext } as any)).rejects.toThrow(VaultUnavailableError);
    expect(seen).toEqual([]);
  });

  it('does not use grants from another org', async () => {
    const { grant, run } = await setup();
    await grant({ userId: 'u1' }, 'other');
    seen.length = 0;
    expect(await run({ userId: 'u1' })).toMatchObject({ status: 403, body: expect.stringContaining('no_credential') });
    expect(seen).toEqual([]);
  });

  it('separates delegated and autonomous agent access', async () => {
    const { grant, run } = await setup();
    await grant({ userId: 'u1', delegateAgentId: 'a1' });
    expect(await run({ userId: 'u1', agentId: 'a1' })).toMatchObject({ status: 200 });
    expect(await run({ userId: 'u1', agentId: 'a2' })).toMatchObject({
      status: 403,
      body: expect.stringContaining('no_credential'),
    });
    expect(await run({ agentId: 'a1' })).toMatchObject({ status: 403, body: expect.stringContaining('no_credential') });
    await grant({ agentId: 'a3' });
    expect(await run({ agentId: 'a3' })).toMatchObject({ status: 200 });
  });

  it('refuses a revoked grant', async () => {
    const { vault, grant, run, events } = await setup();
    const { id } = await grant({ userId: 'u1' });
    await vault.grants.revoke({ orgId: 'default', userId: 'u1', grantId: id });
    expect(await run({ userId: 'u1' })).toMatchObject({ status: 403, body: expect.stringContaining('no_credential') });
    expect(events.at(-1)).toMatchObject({ status: 403, context: { toolName: 'call-api' } });
  });

  it('keeps the tool result when ending the session fails', async () => {
    const { vault, grant, run } = await setup();
    await grant({ userId: 'u1' });
    vault.endSession = async () => {
      throw new Error('storage down');
    };
    expect(await run({ userId: 'u1' })).toEqual({ status: 200, body: '{"ok":true}' });
  });

  it('fails closed with no authenticated user or agent', async () => {
    const { grant, run } = await setup();
    await grant({ userId: 'u1' });
    await expect(run()).rejects.toBeInstanceOf(VaultUnavailableError);
  });

  it('leaves ctx.vault unset when Mastra has no vault', async () => {
    const { run, captured } = await setup();
    await expect(run({ userId: 'u1', mastra: new Mastra({ logger: false }) })).rejects.toThrow();
    expect(captured()).toBeUndefined();
  });
});
