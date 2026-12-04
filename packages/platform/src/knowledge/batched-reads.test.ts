import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { PlatformKnowledge } from './index';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

type Handler = (operation: string, input: any) => { status?: number; body: unknown };

async function readBody(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text;
}

/** A fake Knowledge service; returns the storage and every operation it was sent, in order. */
async function service(handle: Handler) {
  const calls: Array<{ operation: string; input: any }> = [];
  const server = createServer(async (req, res) => {
    const operation = /\/operations\/([^/?]+)/.exec(req.url ?? '')?.[1] ?? '';
    const { input } = JSON.parse((await readBody(req)) || '{}');
    calls.push({ operation, input });
    const { status = 200, body } = handle(operation, input);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { result: body } : body));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  const storage = await new PlatformKnowledge({
    apiUrl: `http://127.0.0.1:${address.port}`,
    instanceId: 'instance',
    accessToken: 'token',
  }).getStorage();
  return { storage, calls };
}

const unknownOperation = { status: 404, body: { title: 'Not Found', detail: 'Knowledge operation not found' } };
const page = (id: string) => ({ id, name: id });
const pin = (id: string) => ({ id, pageId: `page-${id}` });

describe('batched pin reads', () => {
  it('forwards getPagesAtPaths and listPinsByTier as one request each', async () => {
    const { storage, calls } = await service(operation =>
      operation === 'getPagesAtPaths'
        ? { body: [page('a'), null] }
        : operation === 'listPinsByTier'
          ? { body: { pins: [pin('1')], total: 3 } }
          : unknownOperation,
    );
    const lookups = [
      { scopeId: 's1', path: ['a'] },
      { scopeId: 's2', path: ['b'] },
    ];
    await expect(storage.getPagesAtPaths!({ lookups, read: 'all' })).resolves.toEqual([page('a'), null]);
    const tiers = [['agent:sam'], ['resource:u']];
    await expect(storage.listPinsByTier!({ tiers, read: 'all', limit: 5, count: true })).resolves.toEqual({
      pins: [pin('1')],
      total: 3,
    });
    expect(calls).toEqual([
      { operation: 'getPagesAtPaths', input: { lookups, read: 'all' } },
      { operation: 'listPinsByTier', input: { tiers, read: 'all', limit: 5, count: true } },
    ]);
    // Still offered after a successful call.
    expect(storage.getPagesAtPaths).toBeTypeOf('function');
    expect(storage.listPinsByTier).toBeTypeOf('function');
  });

  it('answers from getPageByPath on a service without getPagesAtPaths, then stops offering it', async () => {
    const { storage, calls } = await service((operation, input) =>
      operation === 'getPageByPath' ? { body: input.path[0] === 'a' ? page('a') : null } : unknownOperation,
    );
    const lookups = [
      { scopeId: 's1', path: ['a'] },
      { scopeId: 's2', path: ['b'] },
    ];
    await expect(storage.getPagesAtPaths!({ lookups, read: 'all' })).resolves.toEqual([page('a'), null]);
    expect(calls.map(call => call.operation)).toEqual(['getPagesAtPaths', 'getPageByPath', 'getPageByPath']);
    expect(calls.slice(1).map(call => call.input)).toEqual([
      { scopeId: 's1', path: ['a'], read: 'all' },
      { scopeId: 's2', path: ['b'], read: 'all' },
    ]);
    // Core reads the method's presence to choose its own per-path reads from now on.
    expect(storage.getPagesAtPaths).toBeUndefined();
  });

  it('answers from listPins tier by tier on a service without listPinsByTier, then stops offering it', async () => {
    // Tier 1 holds pins 3 and 1 (newest first); tier 2 holds 1 again and 2. 4 is in no tier.
    const byAudience: Record<string, string[]> = { 'agent:sam': ['3', '1'], 'resource:u': ['1', '2'] };
    const { storage, calls } = await service((operation, input) => {
      if (operation !== 'listPins') return unknownOperation;
      if (input.count && input.limit === 1) return { body: { pins: [], total: 3 } };
      const ids = input.audience.flatMap((a: string) => byAudience[a] ?? []);
      const start = input.cursor ? Number(input.cursor) : 0;
      const slice = ids.slice(start, start + 1);
      return { body: { pins: slice.map(pin), ...(start + 1 < ids.length && { nextCursor: String(start + 1) }) } };
    });
    const result = await storage.listPinsByTier!({
      tiers: [['agent:sam'], ['resource:u']],
      read: 'all',
      withBody: true,
      excludePageIds: ['page-9'],
      limit: 3,
      count: true,
    });
    expect(result).toEqual({ pins: [pin('3'), pin('1'), pin('2')], total: 3 });
    const listCalls = calls.filter(call => call.operation === 'listPins').map(call => call.input);
    for (const input of listCalls)
      expect(input).toMatchObject({ read: 'all', withBody: true, excludePageIds: ['page-9'] });
    // The total counts pins matching any tier.
    expect(listCalls.at(-1)).toMatchObject({ audience: ['agent:sam', 'resource:u'], limit: 1, count: true });
    expect(storage.listPinsByTier).toBeUndefined();
  });

  it('stops at the limit and counts nothing unless asked', async () => {
    const { storage, calls } = await service((operation, input) =>
      operation === 'listPins'
        ? { body: { pins: input.audience[0] === 'a' ? [pin('1'), pin('2')] : [pin('3')] } }
        : unknownOperation,
    );
    await expect(storage.listPinsByTier!({ tiers: [['a'], ['b']], read: 'all', limit: 1 })).resolves.toEqual({
      pins: [pin('1')],
    });
    expect(calls.map(call => call.operation)).toEqual(['listPinsByTier', 'listPins']);
  });

  it('still fails on any other error', async () => {
    const { storage } = await service(() => ({
      status: 404,
      body: { title: 'Not Found', detail: 'Knowledge instance not found' },
    }));
    await expect(storage.getPagesAtPaths!({ lookups: [], read: 'all' })).rejects.toThrow(
      'Knowledge instance not found',
    );
    await expect(storage.listPinsByTier!({ tiers: [['a']], read: 'all' })).rejects.toThrow(
      'Knowledge instance not found',
    );
    expect(storage.getPagesAtPaths).toBeTypeOf('function');
    expect(storage.listPinsByTier).toBeTypeOf('function');
  });
});
