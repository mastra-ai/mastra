import { describe, expect, it } from 'vitest';

import { TABLE_INDEX_MAP } from '../../../server/index-map';
import { mastraStorage } from '../../../server/storage';
import type { ConvexAdminClient } from '../../client';
import type { StorageRequest, StorageResponse } from '../../types';
import { MemoryConvex } from './index';

type Row = Record<string, any>;
type Predicate = (row: Row) => boolean;
type StorageHandlerForTest = typeof mastraStorage & {
  _handler: (ctx: unknown, request: StorageRequest) => Promise<StorageResponse>;
};

/**
 * A small Convex database: indexed reads come back in index order, and `take(n)` stops
 * after n matches. `scanned` counts every document a query walked, the cost Convex bills.
 */
class FakeConvexDb {
  scanned = 0;
  constructor(private readonly tables: Record<string, Row[]>) {}

  query(table: string) {
    return new FakeQuery(this, table, [...(this.tables[table] ?? [])]);
  }
}

class FakeQuery {
  private predicate: Predicate = () => true;

  constructor(
    private readonly db: FakeConvexDb,
    private readonly table: string,
    private rows: Row[],
  ) {}

  withIndex(name: string, range: (q: any) => any) {
    const equals: Array<[string, unknown]> = [];
    const builder = {
      eq(field: string, value: unknown) {
        equals.push([field, value]);
        return builder;
      },
    };
    range(builder);
    const fields = [...TABLE_INDEX_MAP[this.table]!.find(index => index.name === name)!.fields, '_creationTime'];
    this.rows = this.rows
      .filter(row => equals.every(([field, value]) => row[field] === value))
      .sort((a, b) => {
        for (const field of fields) {
          if (a[field] < b[field]) return -1;
          if (a[field] > b[field]) return 1;
        }
        return 0;
      });
    return this;
  }

  order(direction: 'asc' | 'desc') {
    if (direction === 'desc') this.rows.reverse();
    return this;
  }

  filter(build: (q: any) => Predicate) {
    const value = (operand: unknown, row: Row) =>
      operand && typeof operand === 'object' && 'field' in operand
        ? row[(operand as { field: string }).field]
        : operand;
    const predicate = build({
      field: (field: string) => ({ field }),
      eq: (a: unknown, b: unknown) => (row: Row) => value(a, row) === value(b, row),
      and:
        (...predicates: Predicate[]) =>
        (row: Row) =>
          predicates.every(p => p(row)),
    });
    const previous = this.predicate;
    this.predicate = row => previous(row) && predicate(row);
    return this;
  }

  async take(limit: number) {
    const result: Row[] = [];
    for (const row of this.rows) {
      if (result.length >= limit) break;
      this.db.scanned++;
      if (this.predicate(row)) result.push(row);
    }
    return result;
  }
}

function messageRow(threadId: string, index: number): Row {
  const id = `${threadId}-${String(index).padStart(4, '0')}`;
  return {
    _id: `doc-${id}`,
    _creationTime: index,
    id,
    thread_id: threadId,
    resourceId: 'resource-1',
    role: 'user',
    type: 'v2',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    content: JSON.stringify({ format: 2, parts: [{ type: 'text', text: `message ${index}` }] }),
  };
}

function createMemory(rows: Row[], { oldServer = false }: { oldServer?: boolean } = {}) {
  const db = new FakeConvexDb({ mastra_messages: rows });
  const requests: StorageRequest[] = [];
  const client = {
    callStorage: async (request: StorageRequest) => {
      requests.push(request);
      if (oldServer && request.op === 'listMessagesWindow') {
        throw new Error(`Unsupported operation ${request.op}`);
      }
      const response = await (mastraStorage as StorageHandlerForTest)._handler({ db }, request);
      if (!response.ok) throw new Error(response.error);
      return response.result;
    },
  } as unknown as ConvexAdminClient;
  return { db, requests, memory: new MemoryConvex({ client }) };
}

const THREAD_SIZE = 1000;
const PER_PAGE = 50;

describe('MemoryConvex bounded message pages', () => {
  const rows = [
    ...Array.from({ length: THREAD_SIZE }, (_, index) => messageRow('thread-1', index)),
    ...Array.from({ length: 200 }, (_, index) => messageRow('thread-2', index)),
  ];

  it('reads only the rows up to the requested page, not the whole thread, for each newest-first page', async () => {
    const { db, memory } = createMemory(rows);
    const scannedPerPage: number[] = [];
    const ids: string[] = [];

    for (let page = 0; page < 3; page++) {
      const before = db.scanned;
      const result = await memory.listMessages({
        threadId: 'thread-1',
        page,
        perPage: PER_PAGE,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      });
      scannedPerPage.push(db.scanned - before);
      ids.push(...result.messages.map(message => message.id));
      expect(result.hasMore).toBe(true);
    }

    expect(scannedPerPage).toEqual([51, 101, 151]);
    expect(ids).toEqual(Array.from({ length: 150 }, (_, index) => `thread-1-${String(999 - index).padStart(4, '0')}`));
  });

  it('applies the resource filter and reports the end of the thread on the last page', async () => {
    const mixed = [
      ...Array.from({ length: 60 }, (_, index) => messageRow('thread-3', index)),
      { ...messageRow('thread-3', 60), resourceId: 'other-resource' },
    ];
    const { memory } = createMemory(mixed);

    const last = await memory.listMessages({
      threadId: 'thread-3',
      resourceId: 'resource-1',
      page: 1,
      perPage: PER_PAGE,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    expect(last.hasMore).toBe(false);
    expect(last.messages.map(message => message.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `thread-3-${String(9 - index).padStart(4, '0')}`),
    );
  });

  it('falls back to the full read when the deployed Convex functions predate the window read', async () => {
    const { db, requests, memory } = createMemory(rows, { oldServer: true });

    for (let page = 0; page < 2; page++) {
      const result = await memory.listMessages({
        threadId: 'thread-1',
        page,
        perPage: PER_PAGE,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      });
      expect(result.messages[0]!.id).toBe(`thread-1-${String(999 - page * PER_PAGE).padStart(4, '0')}`);
    }

    expect(requests.filter(request => request.op === 'listMessagesWindow')).toHaveLength(1);
    expect(db.scanned).toBe(2 * THREAD_SIZE);
  });

  it('keeps the counted read when the caller needs the total', async () => {
    const { requests, memory } = createMemory(rows);

    const result = await memory.listMessages({
      threadId: 'thread-1',
      page: 0,
      perPage: PER_PAGE,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    expect(result.total).toBe(THREAD_SIZE);
    expect(requests.map(request => request.op)).toEqual(['queryTable']);
  });
});

describe('MemoryConvex bounded resource message pages', () => {
  // Two threads of one resource written alternately, plus another resource's thread.
  const rows = [
    ...Array.from({ length: 500 }, (_, index) => messageRow('thread-a', index * 2)),
    ...Array.from({ length: 500 }, (_, index) => messageRow('thread-b', index * 2 + 1)),
    ...Array.from({ length: 300 }, (_, index) => ({ ...messageRow('thread-x', index), resourceId: 'resource-2' })),
  ];

  // The resource read returns each page oldest-first, as the full read always has; the pages
  // themselves step back from the newest message.
  const newestFirst = (ids: string[]) => ids.map(id => Number(id.slice(-4))).sort((a, b) => b - a);

  it('reads only the rows up to the requested page across the resource, newest first', async () => {
    const { db, memory } = createMemory(rows);
    const scannedPerPage: number[] = [];
    const indexes: number[] = [];

    for (let page = 0; page < 3; page++) {
      const before = db.scanned;
      const result = await memory.listMessagesByResourceId({
        resourceId: 'resource-1',
        page,
        perPage: PER_PAGE,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      });
      scannedPerPage.push(db.scanned - before);
      indexes.push(...newestFirst(result.messages.map(message => message.id)));
      expect(result.hasMore).toBe(true);
    }

    expect(scannedPerPage).toEqual([51, 101, 151]);
    expect(indexes).toEqual(Array.from({ length: 150 }, (_, index) => 999 - index));
  });

  it('reports the end of the resource on the last page', async () => {
    const { memory } = createMemory(rows);

    const last = await memory.listMessagesByResourceId({
      resourceId: 'resource-2',
      page: 5,
      perPage: PER_PAGE,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    expect(last.hasMore).toBe(false);
    expect(newestFirst(last.messages.map(message => message.id))).toEqual(
      Array.from({ length: 50 }, (_, index) => 49 - index),
    );
  });

  it('returns the same pages as the full resource read', async () => {
    const windowed = createMemory(rows);
    const full = createMemory(rows, { oldServer: true });
    for (let page = 0; page < 3; page++) {
      const args = {
        resourceId: 'resource-1',
        page,
        perPage: PER_PAGE,
        includeTotal: false,
        orderBy: { field: 'createdAt' as const, direction: 'DESC' as const },
      };
      const [a, b] = await Promise.all([
        windowed.memory.listMessagesByResourceId(args),
        full.memory.listMessagesByResourceId(args),
      ]);
      expect(a.messages.map(message => message.id)).toEqual(b.messages.map(message => message.id));
      expect(a.hasMore).toBe(b.hasMore);
    }
  });

  it('falls back to the full resource read when the deployed Convex functions predate the window read', async () => {
    const { db, requests, memory } = createMemory(rows, { oldServer: true });

    for (let page = 0; page < 2; page++) {
      const result = await memory.listMessagesByResourceId({
        resourceId: 'resource-1',
        page,
        perPage: PER_PAGE,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'DESC' },
      });
      expect(newestFirst(result.messages.map(message => message.id))[0]).toBe(999 - page * PER_PAGE);
    }

    expect(requests.filter(request => request.op === 'listMessagesWindow')).toHaveLength(1);
    expect(db.scanned).toBe(2 * 1000);
  });

  it('keeps the counted read when the caller needs the total', async () => {
    const { requests, memory } = createMemory(rows);

    const result = await memory.listMessagesByResourceId({
      resourceId: 'resource-1',
      page: 0,
      perPage: PER_PAGE,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    expect(result.total).toBe(1000);
    expect(requests.map(request => request.op)).toEqual(['queryTable']);
  });

  it('orders messages with the same createdAt the same way in both reads', async () => {
    // Three messages written in the same millisecond, in creation order A, B, C.
    const tied = ['a', 'b', 'c'].map((name, index) => ({
      ...messageRow('thread-t', index),
      id: `tied-${name}`,
      resourceId: 'resource-3',
      createdAt: new Date(Date.UTC(2026, 0, 2)).toISOString(),
    }));
    for (const direction of ['ASC', 'DESC'] as const) {
      const windowed = createMemory(tied);
      const full = createMemory(tied, { oldServer: true });
      const pages = async (memory: MemoryConvex) => {
        const ids: string[] = [];
        for (let page = 0; page < 3; page++) {
          const result = await memory.listMessagesByResourceId({
            resourceId: 'resource-3',
            page,
            perPage: 1,
            includeTotal: false,
            orderBy: { field: 'createdAt', direction },
          });
          ids.push(...result.messages.map(message => message.id));
        }
        return ids;
      };
      const expected = direction === 'ASC' ? ['tied-a', 'tied-b', 'tied-c'] : ['tied-c', 'tied-b', 'tied-a'];
      expect(await pages(windowed.memory)).toEqual(expected);
      expect(await pages(full.memory)).toEqual(expected);
    }
  });

  it('pages an empty resource id instead of failing', async () => {
    const { memory } = createMemory(rows);

    const result = await memory.listMessagesByResourceId({
      resourceId: '',
      page: 0,
      perPage: PER_PAGE,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });

    expect(result.messages).toEqual([]);
    expect(result.hasMore).toBe(false);
  });
});
