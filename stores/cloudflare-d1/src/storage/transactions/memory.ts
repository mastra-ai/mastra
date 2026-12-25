// Kept identical in stores/cloudflare-d1/src/storage/transactions and stores/cloudflare/src/do/storage/transactions.
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import { createStorageErrorId } from '@mastra/core/storage';
import type { StorageResourceType } from '@mastra/core/storage';
import { read } from './plan';
import type { Row, Statement, TransactionBody, TransactionPlan } from './plan';

export function toThread(row: Row): StorageThreadType {
  return {
    id: row.id as string,
    resourceId: row.resourceId as string,
    title: row.title as string,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : {},
    createdAt: new Date(row.createdAt as string),
    updatedAt: new Date(row.updatedAt as string),
  };
}

export function toResource(row: Row): StorageResourceType {
  return {
    id: row.id as string,
    workingMemory: (row.workingMemory as string | null) ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    createdAt: new Date(row.createdAt as string),
    updatedAt: new Date(row.updatedAt as string),
  };
}

function answer<T>(value: T): TransactionPlan<T> {
  return { result: () => value };
}

/** Transaction bodies for the memory writes that depend on what is stored. */
export class MemoryTransactions {
  constructor(
    private readonly store: string,
    private readonly tables: { threads: string; messages: string; resources: string; fences: string },
  ) {}

  #threadNotFound(operation: string, text: string, details: Record<string, string>): MastraError {
    return new MastraError({
      id: createStorageErrorId(this.store, operation, 'NOT_FOUND'),
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.USER,
      text,
      details: { status: 404, ...details },
    });
  }

  /** Writes only the fields given, with `metadata` merged into the stored metadata. */
  *updateThread(
    id: string,
    { title, metadata }: { title?: string; metadata?: Record<string, unknown> },
  ): TransactionBody<StorageThreadType> {
    const [[row]] = (yield* read(this.#readThread(id))) as [Row[]];
    if (!row) throw this.#threadNotFound('UPDATE_THREAD', `Thread ${id} not found`, { threadId: id });
    return this.#writeThread(row, { title, metadata });
  }

  /** `update` sees the stored thread. It runs again when another write lands before its result is stored. */
  *updateThreadMetadata({
    id,
    resourceId,
    update,
  }: {
    id: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
  }): TransactionBody<StorageThreadType | null> {
    const [[row]] = (yield* read(this.#readThread(id))) as [Row[]];
    if (!row || (resourceId !== undefined && row.resourceId !== resourceId)) return answer(null);
    const thread = toThread(row);
    const metadata = update(thread);
    return metadata ? this.#writeThread(row, { metadata }) : answer(thread);
  }

  #readThread(id: string): Statement {
    return { sql: `SELECT * FROM ${this.tables.threads} WHERE id = ?`, params: [id] };
  }

  #writeThread(
    row: Row,
    { title, metadata }: { title?: string; metadata?: Record<string, unknown> },
  ): TransactionPlan<StorageThreadType> {
    const stored = toThread(row);
    const updatedAt = new Date();
    const merged = { ...stored.metadata, ...metadata };
    const set: Record<string, string> = { updatedAt: updatedAt.toISOString() };
    if (title !== undefined) set.title = title;
    if (metadata !== undefined) set.metadata = JSON.stringify(merged);
    return {
      guards: [
        {
          sql: `EXISTS (SELECT 1 FROM ${this.tables.threads} WHERE id = ? AND resourceId = ? AND metadata IS ?)`,
          params: [stored.id, stored.resourceId, row.metadata as string | null],
        },
      ],
      statements: [
        {
          sql: `UPDATE ${this.tables.threads} SET ${Object.keys(set)
            .map(column => `${column} = ?`)
            .join(', ')} WHERE id = ?`,
          params: [...Object.values(set), stored.id],
        },
      ],
      result: () => ({ ...stored, title: title ?? stored.title, metadata: merged, updatedAt }),
    };
  }

  *mergeWorkingMemory(
    resourceId: string,
    merge: (existing: string | undefined) => string,
  ): TransactionBody<StorageResourceType> {
    const { resources } = this.tables;
    const [[row]] = (yield* read({ sql: `SELECT * FROM ${resources} WHERE id = ?`, params: [resourceId] })) as [Row[]];
    const updatedAt = new Date();
    const now = updatedAt.toISOString();
    if (!row) {
      const workingMemory = merge(undefined);
      return {
        guards: [{ sql: `NOT EXISTS (SELECT 1 FROM ${resources} WHERE id = ?)`, params: [resourceId] }],
        statements: [
          {
            sql: `INSERT INTO ${resources} (id, workingMemory, metadata, createdAt, updatedAt) VALUES (?, ?, '{}', ?, ?)`,
            params: [resourceId, workingMemory, now, now],
          },
        ],
        result: () => ({ id: resourceId, workingMemory, metadata: {}, createdAt: updatedAt, updatedAt }),
      };
    }
    const resource = toResource(row);
    const workingMemory = merge(resource.workingMemory);
    return {
      guards: [
        {
          sql: `EXISTS (SELECT 1 FROM ${resources} WHERE id = ? AND workingMemory IS ?)`,
          params: [resourceId, row.workingMemory as string | null],
        },
      ],
      statements: [
        {
          sql: `UPDATE ${resources} SET workingMemory = ?, updatedAt = ? WHERE id = ?`,
          params: [workingMemory, now, resourceId],
        },
      ],
      result: () => ({ ...resource, workingMemory, updatedAt }),
    };
  }

}
