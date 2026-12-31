import { ErrorCategory, MastraError } from '@mastra/core/error';
import type { StorageThreadType } from '@mastra/core/memory';
import { calculatePagination, normalizePerPage, TABLE_MESSAGES, TABLE_THREADS } from '@mastra/core/storage';
import type { RunFence, StorageListThreadsInput, StorageListThreadsOutput } from '@mastra/core/storage';

import { asBindParameters, executeOptions, jsonBind, rows } from '../../../shared/connection';
import type { ObjectRow } from '../../../shared/connection';
import { assertJsonPath } from '../../../vector/identifiers';
import type { OracleTxClient } from '../../db';
import { claimTransaction } from '../../db/run-fencing';
import { toDate } from '../../domain-utils';
import { MESSAGE_RESOURCE_ID, THREAD_CREATED_AT, THREAD_RESOURCE_ID, THREAD_UPDATED_AT } from './schema';
import {
  assertMemoryFence,
  deleteSemanticRecallVectors,
  optionalStringBind,
  paginationClause,
  parseJson,
  parseOptionalString,
  storageError,
  table,
} from './utils';
import type { MemoryContext } from './utils';

// Thread CRUD + listing. Thread deletion also sweeps semantic-recall vectors
// and messages belonging to the thread (see utils.ts for the vector cleanup).

type ThreadRow = {
  id: string;
  resourceId: string;
  title?: string | null;
  metadata?: unknown;
  createdAt: Date | string;
  updatedAt: Date | string;
};

export async function getThreadById(
  ctx: MemoryContext,
  { threadId, resourceId }: { threadId: string; resourceId?: string },
): Promise<StorageThreadType | null> {
  try {
    return await ctx.db.withConnection(async connection => {
      const binds: Record<string, unknown> = { threadId };
      const conditions = ['id = :threadId'];
      if (resourceId !== undefined) {
        conditions.push(`${THREAD_RESOURCE_ID} = :resourceId`);
        binds.resourceId = resourceId;
      }

      const result = await connection.execute<ObjectRow>(
        `${threadSelect()} FROM ${table(ctx, TABLE_THREADS)} WHERE ${conditions.join(' AND ')}`,
        asBindParameters(binds),
        executeOptions(),
      );
      const row = rows(result)[0] as ThreadRow | undefined;
      return row ? parseThread(row) : null;
    });
  } catch (error) {
    throw storageError('GET_THREAD_BY_ID', 'FAILED', { threadId }, error);
  }
}

export async function saveThread(
  ctx: MemoryContext,
  { thread, fence }: { thread: StorageThreadType; fence?: RunFence },
): Promise<StorageThreadType> {
  try {
    // The row lock keeps other saves and moves out until this commits. A missing row can't be locked:
    // when another save inserts it first, the insert fails and the retry finds that row.
    return await claimTransaction(ctx.db, async client => {
      await assertMemoryFence(ctx, client, fence, 'saveThread');
      const stored = await lockThread(ctx, client, thread.id);
      if (!stored) {
        await insertThreadRow(ctx, client, thread);
        return thread;
      }
      if (stored.resourceId !== thread.resourceId) {
        throw storageError(
          'SAVE_THREAD',
          'RESOURCE_ID_MISMATCH',
          { threadId: thread.id, resourceId: thread.resourceId },
          new Error(
            `Thread ${thread.id} already exists and belongs to a different resource. Use updateThreadResourceId to move a thread and its messages to another resource.`,
          ),
          ErrorCategory.USER,
        );
      }
      await client.none(
        `UPDATE ${table(ctx, TABLE_THREADS)}
         SET title = :title, metadata = :metadata, ${THREAD_UPDATED_AT} = :updatedAt
         WHERE id = :id`,
        {
          id: thread.id,
          title: optionalStringBind(thread.title),
          metadata: jsonBind(thread.metadata ?? {}),
          updatedAt: thread.updatedAt ?? new Date(),
        },
      );
      return { ...thread, createdAt: stored.createdAt };
    });
  } catch (error) {
    if (error instanceof MastraError) throw error;
    throw storageError('SAVE_THREAD', 'FAILED', { threadId: thread.id }, error);
  }
}

/**
 * Inserts a new thread. An existing row fails the insert (ORA-00001) instead of being updated:
 * `cloneThread` (memory/index.ts) reports it as DESTINATION_EXISTS, and `saveThread` tries again.
 */
export async function insertThreadRow(
  ctx: Pick<MemoryContext, 'schemaName'>,
  client: Pick<OracleTxClient, 'none'>,
  thread: StorageThreadType,
): Promise<void> {
  await client.none(
    `
        INSERT INTO ${table(ctx, TABLE_THREADS)} (
          id,
          ${THREAD_RESOURCE_ID},
          title,
          metadata,
          ${THREAD_CREATED_AT},
          ${THREAD_UPDATED_AT}
        ) VALUES (
          :id,
          :resourceId,
          :title,
          :metadata,
          :createdAt,
          :updatedAt
        )`,
    {
      id: thread.id,
      resourceId: thread.resourceId,
      title: optionalStringBind(thread.title),
      metadata: jsonBind(thread.metadata ?? {}),
      createdAt: thread.createdAt ?? new Date(),
      updatedAt: thread.updatedAt ?? new Date(),
    },
  );
}

export async function updateThread(
  ctx: MemoryContext,
  {
    id,
    title,
    metadata,
    fence,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  },
): Promise<StorageThreadType> {
  try {
    return await ctx.db.tx(async client => {
      await assertMemoryFence(ctx, client, fence, 'updateThread');
      const thread = await lockThread(ctx, client, id);
      if (!thread) {
        throw storageError(
          'UPDATE_THREAD',
          'FAILED',
          { threadId: id, title },
          new Error(`Thread ${id} not found`),
          ErrorCategory.USER,
        );
      }
      return writeThread(ctx, client, thread, metadata, title);
    });
  } catch (error) {
    if (error instanceof MastraError) throw error;
    throw storageError('UPDATE_THREAD', 'FAILED', { threadId: id, title }, error);
  }
}

export async function updateThreadMetadata(
  ctx: MemoryContext,
  {
    id,
    resourceId,
    update,
    fence,
  }: {
    id: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    fence?: RunFence;
  },
): Promise<StorageThreadType | null> {
  let callbackFailed = false;
  try {
    return await ctx.db.tx(async client => {
      await assertMemoryFence(ctx, client, fence, 'updateThreadMetadata');
      const thread = await lockThread(ctx, client, id);
      if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) return null;
      let metadata: Record<string, unknown> | undefined;
      try {
        metadata = update({ ...thread });
      } catch (error) {
        callbackFailed = true;
        throw error;
      }
      return metadata ? writeThread(ctx, client, thread, metadata) : thread;
    });
  } catch (error) {
    if (callbackFailed || error instanceof MastraError) throw error;
    throw storageError('UPDATE_THREAD_METADATA', 'FAILED', { threadId: id }, error);
  }
}

async function lockThread(ctx: MemoryContext, client: OracleTxClient, id: string) {
  const row = (await client.oneOrNone(`${threadSelect()} FROM ${table(ctx, TABLE_THREADS)} WHERE id = :id FOR UPDATE`, {
    id,
  })) as ThreadRow | null;
  return row ? parseThread(row) : null;
}

async function writeThread(
  ctx: MemoryContext,
  client: OracleTxClient,
  thread: StorageThreadType,
  metadata?: Record<string, unknown>,
  title?: string,
) {
  const merged = metadata && { ...thread.metadata, ...metadata };
  const updatedAt = new Date();
  await client.none(
    `UPDATE ${table(ctx, TABLE_THREADS)}
     SET title = COALESCE(:title, title),
         ${merged ? 'metadata = :metadata,' : ''}
         ${THREAD_UPDATED_AT} = :updatedAt
     WHERE id = :id`,
    { id: thread.id, title: optionalStringBind(title), ...(merged ? { metadata: jsonBind(merged) } : {}), updatedAt },
  );
  return { ...thread, title: title ?? thread.title, metadata: merged ?? thread.metadata, updatedAt };
}

export async function deleteThread(ctx: MemoryContext, { threadId }: { threadId: string }): Promise<void> {
  try {
    await ctx.db.tx(async client => {
      await client.none(`DELETE FROM ${table(ctx, TABLE_MESSAGES)} WHERE thread_id = :threadId`, { threadId });
      // Semantic recall stores embeddings outside the messages table; delete
      // those vector rows in the same transaction as thread/message cleanup.
      await deleteSemanticRecallVectors(ctx, client, threadId);
      await client.none(`DELETE FROM ${table(ctx, TABLE_THREADS)} WHERE id = :threadId`, { threadId });
    });
  } catch (error) {
    throw storageError('DELETE_THREAD', 'FAILED', { threadId }, error);
  }
}

export async function updateThreadResourceId(
  ctx: MemoryContext,
  { threadId, resourceId }: { threadId: string; resourceId: string },
): Promise<StorageThreadType> {
  try {
    return await ctx.db.tx(async client => {
      // SELECT ... FOR UPDATE locks the thread row for the life of the transaction, so concurrent
      // transfers of the same thread serialize here. Combined with running the thread and message
      // updates in one transaction, this prevents the thread and its messages from ending up under
      // different resources.
      const row = (await client.oneOrNone(
        `${threadSelect()} FROM ${table(ctx, TABLE_THREADS)} WHERE id = :threadId FOR UPDATE`,
        { threadId },
      )) as ThreadRow | null;

      if (!row) {
        throw new Error(`Thread "${threadId}" not found`);
      }

      const normalized = parseThread(row);
      if (normalized.resourceId === resourceId) {
        return normalized;
      }

      const updatedAt = new Date();
      await client.none(
        `UPDATE ${table(ctx, TABLE_THREADS)} SET ${THREAD_RESOURCE_ID} = :resourceId, ${THREAD_UPDATED_AT} = :updatedAt WHERE id = :threadId`,
        { resourceId, updatedAt, threadId },
      );
      await client.none(
        `UPDATE ${table(ctx, TABLE_MESSAGES)} SET ${MESSAGE_RESOURCE_ID} = :resourceId WHERE thread_id = :threadId`,
        { resourceId, threadId },
      );

      return { ...normalized, resourceId, updatedAt };
    });
  } catch (error) {
    throw storageError('UPDATE_THREAD_RESOURCE_ID', 'FAILED', { threadId, resourceId }, error);
  }
}

export async function listThreads(
  ctx: MemoryContext,
  args: StorageListThreadsInput,
): Promise<StorageListThreadsOutput> {
  const { page = 0, perPage: perPageInput, orderBy, filter } = args;

  try {
    ctx.validatePaginationInput(page, perPageInput ?? 100);
    ctx.validateMetadataKeys(filter?.metadata);
  } catch (error) {
    throw storageError('LIST_THREADS', 'INVALID_INPUT', { page }, error, ErrorCategory.USER);
  }

  const perPage = normalizePerPage(perPageInput, 100);
  const { offset, perPage: perPageForResponse } = calculatePagination(page, perPageInput, perPage);

  try {
    return await ctx.db.withConnection(async connection => {
      const { field, direction } = ctx.parseOrderBy(orderBy);
      const { sql: whereClause, binds } = threadWhereClause(filter);
      const baseQuery = `FROM ${table(ctx, TABLE_THREADS)} ${whereClause}`;
      // Count before fetching rows so the response can match Mastra's
      // pagination contract even when this page is empty.
      const countResult = await connection.execute<ObjectRow>(
        `SELECT COUNT(*) AS "count" ${baseQuery}`,
        asBindParameters(binds),
        executeOptions(),
      );
      const total = Number(rows(countResult)[0]?.count ?? 0);

      if (total === 0 || perPage === 0) {
        return { threads: [], total, page, perPage: perPageForResponse, hasMore: false };
      }

      const pagination = paginationClause(perPageInput, perPage, offset);
      const result = await connection.execute<ObjectRow>(
        `${threadSelect()} ${baseQuery} ORDER BY ${threadOrderColumn(field)} ${direction} ${pagination}`,
        asBindParameters(binds),
        executeOptions(),
      );
      const threads = rows(result).map(row => parseThread(row as ThreadRow));

      return {
        threads,
        total,
        page,
        perPage: perPageForResponse,
        hasMore: perPageInput === false ? false : offset + perPage < total,
      };
    });
  } catch (error) {
    throw storageError('LIST_THREADS', 'FAILED', { page }, error);
  }
}

function threadWhereClause(filter?: StorageListThreadsInput['filter']): {
  sql: string;
  binds: Record<string, unknown>;
} {
  const conditions: string[] = [];
  const binds: Record<string, unknown> = {};
  if (filter?.resourceId) {
    conditions.push(`${THREAD_RESOURCE_ID} = :resourceId`);
    binds.resourceId = filter.resourceId;
  }
  if (filter?.metadata) {
    let index = 0;
    for (const [key, value] of Object.entries(filter.metadata)) {
      const bindName = `metadata${index++}`;
      conditions.push(`${jsonValue('metadata', key, value)} = :${bindName}`);
      binds[bindName] = normalizeMetadataBind(value);
    }
  }
  return { sql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', binds };
}

function jsonValue(column: string, path: string, comparisonValue: unknown): string {
  const jsonPath = assertJsonPath(path);
  if (typeof comparisonValue === 'number') {
    return `JSON_VALUE(${column}, '${jsonPath}' RETURNING NUMBER NULL ON ERROR)`;
  }
  return `JSON_VALUE(${column}, '${jsonPath}' RETURNING VARCHAR2(4000) NULL ON ERROR)`;
}

function normalizeMetadataBind(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return String(value);
  return value;
}

function parseThread(row: ThreadRow): StorageThreadType {
  return {
    id: String(row.id),
    resourceId: String(row.resourceId),
    title: parseOptionalString(row.title),
    metadata: parseJson(row.metadata),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function threadSelect(): string {
  return `SELECT id AS "id", ${THREAD_RESOURCE_ID} AS "resourceId", title AS "title", metadata AS "metadata", ${THREAD_CREATED_AT} AS "createdAt", ${THREAD_UPDATED_AT} AS "updatedAt"`;
}

function threadOrderColumn(field: string): string {
  return field === 'updatedAt' ? THREAD_UPDATED_AT : THREAD_CREATED_AT;
}
