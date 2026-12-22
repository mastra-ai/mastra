import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { afterEach, describe, expect, it } from 'vitest';

import { PlatformKnowledge } from './index';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function readBody(req: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text;
}

/** A fake Knowledge service; returns the storage and every operation it was sent, in order. */
async function service(handle: (operation: string, input: any) => { status?: number; body: unknown }) {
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

const input = {
  address: 'docs:acme',
  scopeId: 's1',
  remaining: [{ id: 'p1', version: 2, parentId: 's1', scopeId: 's1', isScope: false }],
  known: [],
  maxNew: 10,
  deletedBy: 'host',
};

describe('internal index records through PlatformKnowledge', () => {
  it('keeps manifest records private to the service', async () => {
    const { storage, calls } = await service(() => ({
      status: 404,
      body: { title: 'Not Found', detail: 'Knowledge operation not found' },
    }));
    expect(storage.getCapabilities().supportsIndexRecords).toBe(false);
    await expect(storage.readIndexRecords({ namespace: 'krev1', keys: ['hit:ab'] })).rejects.toBeInstanceOf(
      KnowledgeUnsupportedCapabilityError,
    );
    await expect(storage.listIndexRecords({ namespace: 'krev1', prefix: 'hit:', limit: 5 })).rejects.toBeInstanceOf(
      KnowledgeUnsupportedCapabilityError,
    );
    await expect(
      storage.commitIndexRecords({
        namespace: 'krev1',
        changes: [{ key: 'hit:ab', expected: null, value: 'pending:1' }],
      }),
    ).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
    expect(calls).toEqual([]);
  });
});

describe('scope deletion through PlatformKnowledge', () => {
  it('sends each chunk to the service as one operation', async () => {
    const result = { deleted: ['p1'], kept: [], found: [], notes: [{ id: 'n1', pageId: 'p1' }], itemRefs: [] };
    const { storage, calls } = await service(operation =>
      operation === 'deleteScopeChunk'
        ? { body: result }
        : { status: 500, body: { detail: `unexpected ${operation}` } },
    );
    await expect(storage.deleteScopeChunk(input)).resolves.toEqual(result);
    expect(calls).toEqual([{ operation: 'deleteScopeChunk', input }]);
  });

  it('reports scope deletion as unsupported on a service without the operation', async () => {
    const { storage, calls } = await service(() => ({
      status: 404,
      body: { title: 'Not Found', detail: 'Knowledge operation not found' },
    }));
    await expect(storage.deleteScopeChunk(input)).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
    expect(calls.map(call => call.operation)).toEqual(['deleteScopeChunk']);
  });
});
