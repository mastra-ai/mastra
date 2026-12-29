import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import {
  KnowledgeUnsupportedCapabilityError,
  KnowledgeSchemaRequiredError,
  KnowledgeSequenceNotFoundError,
  KnowledgeSequenceItemInvalidError,
  KnowledgeSequenceItemPropertiesError,
  KnowledgeSequencePageItemError,
  KnowledgeSequenceItemVersionError,
} from '@mastra/core/storage';
import { afterEach, describe, expect, it } from 'vitest';

import { PlatformKnowledge, decodeKnowledgeTransport, encodeKnowledgeTransport } from './index';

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

/** A fake Knowledge service speaking the client's transport; returns the storage and every operation it was sent. */
async function service(handle: Handler) {
  const calls: Array<{ operation: string; input: any }> = [];
  const server = createServer(async (req, res) => {
    const operation = decodeURIComponent(/\/operations\/([^/?]+)/.exec(req.url ?? '')?.[1] ?? '');
    const { input } = decodeKnowledgeTransport<{ input: any }>((await readBody(req)) || '{}');
    calls.push({ operation, input });
    const { status = 200, body } = handle(operation, input);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 200 ? encodeKnowledgeTransport({ result: body }) : JSON.stringify(body));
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
const at = new Date('2025-11-15T09:30:00.000Z');

describe('sequences through PlatformKnowledge', () => {
  it('never falls back to an older service that would ignore item filters or repeat a page', async () => {
    const { storage, calls } = await service(operation =>
      operation === 'sequences.searchItems' ? { body: [{ id: 'unfiltered' }] } : unknownOperation,
    );
    const input = { query: 'release', read: 'all' as const, limit: 50 };
    for (const options of [{ properties: { edition: 2 } }, { cursor: 'last' }]) {
      await expect(storage.sequences!.searchItems({ ...input, ...options })).rejects.toMatchObject({
        name: 'KnowledgeUnsupportedCapabilityError',
      });
    }
    await expect(storage.sequences!.searchItems(input)).resolves.toEqual([{ id: 'unfiltered' }]);
    expect(calls.map(call => call.operation)).toEqual(['searchSequenceItemsWithOptions', 'sequences.searchItems']);
  });

  it('preserves a typed refusal from a service whose adapter lacks filtered search', async () => {
    const detail = 'This Knowledge storage adapter does not expose item search property filters and cursors.';
    const { storage } = await service(() => ({
      status: 400,
      body: { name: 'KnowledgeUnsupportedCapabilityError', detail },
    }));
    const result = storage.sequences!.searchItems({ query: 'release', read: 'all', limit: 50, properties: {} });
    await expect(result).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
    await expect(result).rejects.toMatchObject({ message: detail, status: 400 });
  });

  it('sends item properties and the anchor together on the guarded operation', async () => {
    const { storage } = await service((operation, input) =>
      operation === 'searchSequenceItemsWithOptions' && input.properties.edition === 2 && input.cursor === 'first'
        ? { body: [{ id: 'second' }] }
        : unknownOperation,
    );
    await expect(
      storage.sequences!.searchItems({
        query: 'release',
        read: 'all',
        limit: 1,
        properties: { edition: 2 },
        cursor: 'first',
      }),
    ).resolves.toEqual([{ id: 'second' }]);
  });

  it('sends sequence page creation and item writes to the service as one operation each', async () => {
    const page = { id: 'p1', name: 'Log', scopeId: 's1', createdAt: at };
    const { storage, calls } = await service(operation =>
      operation === 'createSequencePage'
        ? { body: page }
        : operation === 'writeSequenceItems'
          ? { body: { results: [{ status: 'created', item: { id: 'i1', occurredAt: at } }], ref: 'org:acme#log' } }
          : unknownOperation,
    );
    expect(storage.getCapabilities().supportsSequenceWrites).toBe(true);

    const create = {
      page: { parentId: 's1', name: 'Log', provenance: { author: 'agent:sam' } },
      sequence: { orderBy: 'timeline' as const },
    };
    await expect(storage.createSequencePage(create)).resolves.toEqual(page);

    const write = {
      pageId: 'p1',
      read: 'all' as const,
      expect: { scopeId: 's1', item: { externalId: 'agent:s1/x', type: null, writtenBy: 'agent:sam' } },
      write: {
        op: 'upsert' as const,
        items: [{ externalId: 'agent:s1/x', occurredAt: at, body: 'Shipped', writtenBy: 'agent:sam' }],
      },
    };
    const written = await storage.writeSequenceItems(write as never);
    expect(written.ref).toBe('org:acme#log');
    expect(written.results[0]).toMatchObject({ item: { occurredAt: at } });

    // Dates cross the wire as dates, and nothing else is sent: no lock, no transaction.
    expect(calls).toEqual([
      { operation: 'createSequencePage', input: create },
      { operation: 'writeSequenceItems', input: write },
    ]);
  });

  it('forwards sequence reads, with maps and dates intact', async () => {
    const sequence = { pageId: 'p1', orderBy: 'timeline', itemSchema: null, createdAt: at };
    const { storage, calls } = await service((operation, input) => {
      if (operation === 'sequences.getSequence') return { body: sequence };
      if (operation === 'sequences.listItems')
        return { body: { items: [{ id: 'i1', occurredAt: at }], nextCursor: null } };
      if (operation === 'sequences.getItemLinkRevisions')
        return { body: new Map(input.itemIds.map((id: string) => [id, 3])) };
      if (operation === 'sequences.replaceItemLinks') return { body: true };
      return unknownOperation;
    });
    const sequences = storage.sequences!;
    await expect(sequences.getSequence({ pageId: 'p1' })).resolves.toEqual(sequence);
    await expect(sequences.listItems({ sequenceId: 'p1', read: 'all' } as never)).resolves.toEqual({
      items: [{ id: 'i1', occurredAt: at }],
      nextCursor: null,
    });
    const revisions = await sequences.getItemLinkRevisions({ sequenceId: 'p1', itemIds: ['i1', 'i2'] });
    expect(revisions).toEqual(
      new Map([
        ['i1', 3],
        ['i2', 3],
      ]),
    );
    await expect(
      sequences.replaceItemLinks({
        sequenceId: 'p1',
        itemId: 'i1',
        expectedVersion: 2,
        expectedLinkRevision: 3,
        bodyLinks: [],
      }),
    ).resolves.toBe(true);
    expect(calls.map(call => call.operation)).toEqual([
      'sequences.getSequence',
      'sequences.listItems',
      'sequences.getItemLinkRevisions',
      'sequences.replaceItemLinks',
    ]);
  });

  it('upserts through a single guarded operation and preserves reported refusals', async () => {
    const item = { externalId: 'law', occurredAt: at, writtenBy: 'host', resolvedSchema: null };
    const { storage, calls } = await service(operation =>
      operation === 'upsertSequenceItems'
        ? {
            body: [
              { status: 'created', item },
              { status: 'refused', error: { name: 'TypeError', message: 'Missing date' } },
            ],
          }
        : unknownOperation,
    );
    const input = {
      sequenceId: 'p1',
      items: [item, { ...item, externalId: 'other', occurredAt: null }],
      refusals: 'report' as const,
      activity: { author: 'host' },
    };
    const result = await storage.sequences!.upsertItems(input);
    expect(result).toEqual([
      { status: 'created', item },
      { status: 'refused', error: new TypeError('Missing date') },
    ]);
    expect(calls).toEqual([{ operation: 'upsertSequenceItems', input }]);
  });

  it.each(['law', null])('preserves reported property errors for item type %s', async itemType => {
    const original = new KnowledgeSequenceItemPropertiesError(itemType, 'edition', 'must be numeric');
    const { storage } = await service(() => ({
      body: [{ status: 'refused', error: { ...original, name: original.name, message: original.message } }],
    }));
    const [result] = await storage.sequences!.upsertItems({
      sequenceId: 'p1',
      items: [{ externalId: 'law', writtenBy: 'host', resolvedSchema: null }],
      refusals: 'report',
    });
    expect(result).toMatchObject({
      status: 'refused',
      error: { field: 'properties', itemType, key: 'edition', message: original.message },
    });
    expect(result).toMatchObject({ error: expect.any(KnowledgeSequenceItemPropertiesError) });
  });

  it.each([
    [400, new KnowledgeSchemaRequiredError()],
    [404, new KnowledgeSequenceNotFoundError('p1')],
    [409, new KnowledgeSequencePageItemError('p1', 'law')],
    [409, new KnowledgeSequenceItemVersionError('p1', 'law', 3, null)],
    [400, new KnowledgeSequenceItemInvalidError('occurredAt', 'Missing date')],
    [400, new KnowledgeSequenceItemPropertiesError('law', 'edition', 'must be numeric')],
  ] as const)('rebuilds a thrown sequence error (%i, %s)', async (status, original) => {
    const { storage } = await service(() => ({ status, body: { ...original, detail: original.message } }));
    const write = storage.sequences!.upsertItems({
      sequenceId: 'p1',
      items: [{ externalId: 'law', writtenBy: 'host', resolvedSchema: null }],
    });
    await expect(write).rejects.toBeInstanceOf(original.constructor);
    await expect(write).rejects.toMatchObject({ ...original, message: original.message });
  });

  it('never sends raw sequence writes or locks', async () => {
    const { storage, calls } = await service(() => unknownOperation);
    const sequences = storage.sequences!;
    await expect(sequences.lockSequence({ sequenceId: 'p1' })).rejects.toThrow(/lockSequence/);
    await expect(sequences.markSequence({ pageId: 'p1', orderBy: 'timeline' })).rejects.toThrow(/markSequence/);
    await expect(sequences.upsertItems({ sequenceId: 'p1', items: [] })).resolves.toEqual([]);
    await expect(sequences.removeItems({ sequenceId: 'p1', items: [] })).rejects.toThrow(/removeItems/);
    await expect(sequences.purgeItems({ sequenceId: 'p1', deletedBefore: at, limit: 1 })).rejects.toThrow(/purgeItems/);
    expect(calls).toEqual([]);
  });

  it('reads no sequences from a service without sequence operations, then stops offering them', async () => {
    const { storage, calls } = await service(() => unknownOperation);
    await expect(storage.sequences!.getSequence({ pageId: 'p1' })).resolves.toBeNull();
    expect(storage.sequences).toBeUndefined();
    expect(storage.getCapabilities().supportsSequenceWrites).toBe(false);
    expect(calls.map(call => call.operation)).toEqual(['sequences.getSequence']);
  });

  it('refuses sequence writes as unsupported on a service without them', async () => {
    const { storage } = await service(() => unknownOperation);
    await expect(
      storage.createSequencePage({
        page: { parentId: 's1', name: 'Log', provenance: { author: 'agent:sam' } },
        sequence: { orderBy: 'timeline' },
      }),
    ).rejects.toThrow(/sequences/);
    expect(storage.getCapabilities().supportsSequenceWrites).toBe(false);
  });

  it('keeps the sequence operations a service answers when it lacks others', async () => {
    const { storage, calls } = await service(operation =>
      operation === 'sequences.getSequence'
        ? { body: { pageId: 'p1', orderBy: 'timeline', itemSchema: null } }
        : operation === 'sequences.listItems'
          ? { body: { items: [], nextCursor: null } }
          : operation === 'writeSequenceItems'
            ? { body: { results: [], ref: 'org:acme#log' } }
            : unknownOperation,
    );
    const sequences = storage.sequences!;
    await expect(sequences.searchItems({ sequenceId: 'p1', query: 'x' } as never)).resolves.toEqual([]);
    await expect(
      storage.createSequencePage({
        page: { parentId: 's1', name: 'Log', provenance: { author: 'agent:sam' } },
        sequence: { orderBy: 'timeline' },
      }),
    ).rejects.toThrow(/sequences/);

    expect(storage.sequences).toBeDefined();
    await expect(sequences.getSequence({ pageId: 'p1' })).resolves.toMatchObject({ pageId: 'p1' });
    await expect(sequences.listItems({ sequenceId: 'p1' } as never)).resolves.toEqual({ items: [], nextCursor: null });
    await expect(
      storage.writeSequenceItems({
        pageId: 'p1',
        read: 'all',
        expect: { scopeId: 's1' },
        write: { op: 'remove', items: [] },
      } as never),
    ).resolves.toEqual({ results: [], ref: 'org:acme#log' });
    await expect(sequences.searchItems({ sequenceId: 'p1', query: 'y' } as never)).resolves.toEqual([]);
    expect(calls.map(call => call.operation)).toEqual([
      'sequences.searchItems',
      'createSequencePage',
      'sequences.getSequence',
      'sequences.listItems',
      'writeSequenceItems',
    ]);
  });

  it('round-trips item properties that look like transport wrappers as plain data', () => {
    const properties = {
      a: { __knowledgeMap: 'x' },
      b: { __knowledgeDate: 'not a date', extra: 1 },
      d: { __knowledgeDate: 'not a date' },
      c: { __knowledgeMap: [['k', 1]], extra: true },
      e: { __knowledgeMap: [1] },
      f: { __knowledgeMap: [['k']] },
    };
    expect(decodeKnowledgeTransport(encodeKnowledgeTransport({ properties }))).toEqual({ properties });
  });

  it('sends caller JSON byte for byte, including values shaped like a transport tag', () => {
    // The service as deployed reads only date tags; wrapping values here would change what it stores.
    const value = {
      text: 'a',
      list: [1, { b: 2 }],
      map: { __knowledgeMap: [['k', 1]] },
      date: { __knowledgeDate: '2025-11-15T09:30:00.000Z' },
      literal: { __knowledgeLiteral: { __knowledgeMap: [['k', 1]] } },
      nested: [{ deep: { __knowledgeMap: [['k', 1]] } }],
      notADate: { __knowledgeDate: 'not a date' },
      notAMap: { __knowledgeMap: [1] },
    };
    expect(encodeKnowledgeTransport(value)).toBe(JSON.stringify(value));
    expect(encodeKnowledgeTransport({ at, map: new Map([['k', 1]]) })).toBe(
      JSON.stringify({ at: { __knowledgeDate: at.toISOString() }, map: { __knowledgeMap: [['k', 1]] } }),
    );
  });

  it('stops offering item-link revisions once the service lacks replaceItemLinks, so no rewrite looks lost', async () => {
    const { storage, calls } = await service((operation, input) =>
      operation === 'sequences.getItemLinkRevisions'
        ? { body: new Map(input.itemIds.map((id: string) => [id, 1])) }
        : unknownOperation,
    );
    const sequences = storage.sequences!;
    const write = { sequenceId: 'p1', itemId: 'i1', expectedVersion: 1, expectedLinkRevision: 1, bodyLinks: [] };
    await expect(sequences.getItemLinkRevisions({ sequenceId: 'p1', itemIds: ['i1'] })).resolves.toEqual(
      new Map([['i1', 1]]),
    );
    await expect(sequences.replaceItemLinks(write)).resolves.toBe(false);
    // Core skips items with no revision, so its one retry does not write again.
    await expect(sequences.getItemLinkRevisions({ sequenceId: 'p1', itemIds: ['i1'] })).resolves.toEqual(new Map());
    expect(calls.map(call => call.operation)).toEqual(['sequences.getItemLinkRevisions', 'sequences.replaceItemLinks']);
  });

  it('decodes only date tags in caller data, leaving Map- and literal-shaped values as sent', () => {
    const wire = JSON.stringify({
      map: { __knowledgeMap: [['k', 1]] },
      literal: { __knowledgeLiteral: { __knowledgeMap: [['k', 1]] } },
      at: { __knowledgeDate: at.toISOString() },
    });
    expect(decodeKnowledgeTransport(wire)).toEqual({
      map: { __knowledgeMap: [['k', 1]] },
      literal: { __knowledgeLiteral: { __knowledgeMap: [['k', 1]] } },
      at,
    });
  });

  it('returns Map- and literal-shaped item properties unchanged over HTTP, beside Map results', async () => {
    const properties = {
      plain: { count: 1 },
      map: { __knowledgeMap: [['k', 1]] },
      literal: { __knowledgeLiteral: { __knowledgeMap: [['k', 1]] } },
    };
    const item = { id: 'i1', externalId: 'e1', occurredAt: at, properties };
    const { storage } = await service(operation =>
      operation === 'sequences.listItems'
        ? { body: { items: [item], nextCursor: null } }
        : operation === 'sequences.getItemsByExternalId'
          ? { body: new Map([['e1', item]]) }
          : unknownOperation,
    );
    const sequences = storage.sequences!;
    const listed = await sequences.listItems({ sequenceId: 'p1', read: 'all' } as never);
    expect(listed.items[0]!.properties).toEqual(properties);
    expect(listed.items[0]!.properties!.map).not.toBeInstanceOf(Map);
    const byId = await sequences.getItemsByExternalId({ sequenceId: 'p1', externalIds: ['e1'] } as never);
    expect(byId).toBeInstanceOf(Map);
    expect(byId.get('e1')).toEqual(item);
  });
});

describe('item links and property schemas through PlatformKnowledge', () => {
  it('reads item links from the service, and refuses them as unsupported on a service without them', async () => {
    const window = { links: [{ pageId: 'p1', itemId: 'i1', occurredAt: at }], nextCursor: null };
    const { storage, calls } = await service(operation =>
      operation === 'listItemLinkWindow' ? { body: window } : unknownOperation,
    );
    await expect(storage.listItemLinkWindow({ pageId: 'p2' } as never)).resolves.toEqual(window);
    await expect(storage.listItemLinksTo({ pageId: 'p2' } as never)).rejects.toMatchObject({
      name: 'KnowledgeUnsupportedCapabilityError',
    });
    await expect(storage.listItemLinksTo({ pageId: 'p2' } as never)).rejects.toMatchObject({
      name: 'KnowledgeUnsupportedCapabilityError',
    });
    // The refusal is remembered: the second listItemLinksTo sends nothing.
    expect(calls.map(call => call.operation)).toEqual(['listItemLinkWindow', 'listItemLinksTo']);
  });

  it("answers getSchemas with the service's schemas, or the importer-saved ones from an older service", async () => {
    const schemas = { meeting: { types: { call: {} } } };
    const current = await service(operation => (operation === 'getSchemas' ? { body: schemas } : unknownOperation));
    await expect(current.storage.getSchemas()).resolves.toEqual(schemas);

    const saved = { 'fireflies/meeting': { types: {} } };
    const older = await service(operation =>
      operation === 'sequences.listImporterSchemas' ? { body: saved } : unknownOperation,
    );
    await expect(older.storage.getSchemas()).resolves.toEqual(saved);
    await expect(older.storage.getSchemas()).resolves.toEqual(saved);
    expect(older.calls.map(call => call.operation)).toEqual([
      'getSchemas',
      'sequences.listImporterSchemas',
      'sequences.listImporterSchemas',
    ]);
  });
});
