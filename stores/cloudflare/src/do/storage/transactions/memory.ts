// Kept identical in stores/cloudflare-d1/src/storage/transactions and stores/cloudflare/src/do/storage/transactions.
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraDBMessage, StorageThreadType } from '@mastra/core/memory';
import {
  createStorageErrorId,
  matchesRunFence,
  pendingQueueThreadId,
  QUEUE_THREAD_PREFIX,
  queuedQueueThreadId,
  RunFenceConflictError,
  takenQueueThreadId,
} from '@mastra/core/storage';
import type {
  PendingSignalEnqueueResult,
  RunFence,
  StorageCloneThreadInput,
  StorageColumn,
  StorageCopyThreadOutput,
  StorageResourceType,
  TryAdmitSignalRunArgs,
  TryAdmitSignalRunResult,
} from '@mastra/core/storage';
import type { SqlCondition } from '../sql-builder';
import { read } from './plan';
import type { Row, Statement, TransactionBody, TransactionPlan } from './plan';

/**
 * The run that takes the thread's signals. Not part of core's thread schema, so `init()` adds it. A signal is a
 * message row without a resource, stored under one of the thread's reserved ids (see `queue-thread.ts` in core).
 */
export const SIGNAL_THREAD_COLUMNS = {
  signalRunId: { type: 'text', nullable: true },
} satisfies Record<string, StorageColumn>;

/** Leaves queued signals out of statements that address messages by id. */
export const NOT_A_SIGNAL = `substr(thread_id, 1, ${QUEUE_THREAD_PREFIX.length}) <> '${QUEUE_THREAD_PREFIX}'`;

/** `createdAt` when a saved message replaces a row: a signal of the same thread takes the message's, others keep theirs. */
export function savedCreatedAt(messages: string): string {
  const queues = [pendingQueueThreadId(''), takenQueueThreadId(''), queuedQueueThreadId('')];
  return `CASE WHEN ${messages}.thread_id IN (${queues.map(id => `'${id}' || excluded.thread_id`).join(', ')})
    THEN excluded.createdAt ELSE ${messages}.createdAt END`;
}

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

/** Content is stored as JSON, or as it is when the message carried a plain string. */
function parseContent(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

function toSignals(threadId: string, rows: Row[]): MastraDBMessage[] {
  return rows
    .map(row => {
      const message = {
        id: row.id,
        role: row.role,
        content: parseContent(row.content as string),
        createdAt: new Date(row.createdAt as string),
        threadId,
        ...(row.type !== 'v2' && { type: row.type }),
        ...(typeof row.threadResourceId === 'string' && { resourceId: row.threadResourceId }),
      };
      return message as MastraDBMessage;
    })
    .sort((a, b) => {
      // Ids in code unit order, which is not how SQLite compares text.
      const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
      return byCreatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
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

  #threadNotFound(operation: string, text: string, details: Record<string, string | number>): MastraError {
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
            .join(', ')} WHERE id = ? RETURNING title`,
          params: [...Object.values(set), stored.id],
        },
      ],
      // The title can be newer than the one read above, which only guards the metadata.
      result: ([updated]) => ({ ...stored, title: updated![0]!.title as string, metadata: merged, updatedAt }),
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

  /** Copies a thread and the messages the options select, without reading their content. */
  *copyThread({
    sourceThreadId,
    newThreadId = crypto.randomUUID(),
    resourceId,
    title,
    metadata,
    options,
  }: StorageCloneThreadInput): TransactionBody<StorageCopyThreadOutput> {
    const { threads, messages } = this.tables;
    const { startDate, endDate, messageIds } = options?.messageFilter ?? {};
    const conditions: SqlCondition[] = [{ sql: 'thread_id = ?', params: [sourceThreadId] }];
    if (startDate) conditions.push({ sql: 'createdAt >= ?', params: [new Date(startDate).toISOString()] });
    if (endDate) conditions.push({ sql: 'createdAt <= ?', params: [new Date(endDate).toISOString()] });
    if (messageIds?.length) {
      conditions.push({ sql: 'id IN (SELECT value FROM json_each(?))', params: [JSON.stringify(messageIds)] });
    }
    const [[source], [existing], newestFirst] = (yield* read(
      this.#readThread(sourceThreadId),
      this.#readThread(newThreadId),
      {
        sql: `SELECT id, createdAt FROM ${messages} WHERE ${conditions.map(({ sql }) => sql).join(' AND ')}
          ORDER BY createdAt DESC, id DESC LIMIT ?`,
        // SQLite reads a negative limit as none.
        params: [...conditions.flatMap(({ params }) => params), options?.messageLimit || -1],
      },
    )) as [Row[], Row[], Row[]];
    const refuse = (reason: string, text: string) =>
      new MastraError({
        id: createStorageErrorId(this.store, 'CLONE_THREAD', reason),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text,
        details: { sourceThreadId, newThreadId },
      });
    if (!source) throw refuse('SOURCE_NOT_FOUND', `Source thread with id ${sourceThreadId} not found`);
    if (existing) throw refuse('THREAD_EXISTS', `Thread with id ${newThreadId} already exists`);

    const now = new Date();
    const lastMessageId = newestFirst[0]?.id as string | undefined;
    const thread: StorageThreadType = {
      id: newThreadId,
      resourceId: resourceId || (source.resourceId as string),
      title: title || (source.title ? `Clone of ${source.title}` : ''),
      metadata: { ...metadata, clone: { sourceThreadId, clonedAt: now, ...(lastMessageId && { lastMessageId }) } },
      createdAt: now,
      updatedAt: now,
    };
    const copies = newestFirst.map(row => [row.id as string, crypto.randomUUID(), row.createdAt as string] as const);
    const copied = JSON.stringify(copies);
    const fromCopied = `FROM json_each(?) c JOIN ${messages} m
      ON m.id = c.value ->> '$[0]' AND m.createdAt = c.value ->> '$[2]' AND m.thread_id = ?`;
    return {
      guards: [
        { sql: `NOT EXISTS (SELECT 1 FROM ${threads} WHERE id = ?)`, params: [newThreadId] },
        { sql: `(SELECT COUNT(*) ${fromCopied}) = ?`, params: [copied, sourceThreadId, copies.length] },
      ],
      statements: [
        {
          sql: `INSERT INTO ${threads} (id, resourceId, title, metadata, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`,
          params: [
            thread.id,
            thread.resourceId,
            thread.title,
            JSON.stringify(thread.metadata),
            now.toISOString(),
            now.toISOString(),
          ],
        },
        {
          sql: `INSERT INTO ${messages} (id, thread_id, content, role, type, createdAt, resourceId)
            SELECT c.value ->> '$[1]', ?, m.content, m.role, m.type, m.createdAt, ? ${fromCopied}`,
          params: [thread.id, thread.resourceId, copied, sourceThreadId],
        },
      ],
      result: () => ({ thread, messageIdMap: Object.fromEntries(copies.map(([id, copy]) => [id, copy])) }),
    };
  }

  // Pending signals

  /** Whether `runId` is the thread's signal run. */
  #isSignalRun(threadId: string, runId: string): SqlCondition {
    return {
      sql: `EXISTS (SELECT 1 FROM ${this.tables.threads} WHERE id = ? AND signalRunId = ?)`,
      params: [threadId, runId],
    };
  }

  #moveSignals(from: string, to: string, condition?: SqlCondition): Statement {
    return {
      sql: `UPDATE ${this.tables.messages} SET thread_id = ? WHERE thread_id = ?${condition ? ` AND ${condition.sql}` : ''}`,
      params: [to, from, ...(condition?.params ?? [])],
    };
  }

  setSignalRun(threadId: string, runId: string): Statement[] {
    const { threads } = this.tables;
    return [
      // Signals queued behind another run, or behind none, are released before the run changes.
      this.#moveSignals(queuedQueueThreadId(threadId), pendingQueueThreadId(threadId), {
        sql: `EXISTS (SELECT 1 FROM ${threads} WHERE id = ? AND signalRunId IS NOT ?)`,
        params: [threadId, runId],
      }),
      { sql: `UPDATE ${threads} SET signalRunId = ? WHERE id = ?`, params: [runId, threadId] },
    ];
  }

  // eslint-disable-next-line require-yield -- one batch: the insert repeats the condition its read reports on
  *enqueueSignal({
    message,
    toRunId,
    queued,
  }: {
    message: MastraDBMessage & { threadId: string };
    toRunId?: string;
    queued?: boolean;
  }): TransactionBody<PendingSignalEnqueueResult> {
    const { threads, messages } = this.tables;
    const { threadId } = message;
    const pendingId = pendingQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    const values = [
      typeof message.content === 'object' ? JSON.stringify(message.content) : message.content,
      message.role,
      message.type || 'v2',
      new Date(message.createdAt || Date.now()).toISOString(),
    ];
    const insert = `INSERT INTO ${messages} (id, thread_id, content, role, type, createdAt) SELECT ?,`;
    // An id that exists in any thread or state writes nothing.
    const once = 'ON CONFLICT(id) DO NOTHING';
    if (toRunId === undefined) {
      const target = `CASE WHEN ? AND EXISTS (SELECT 1 FROM ${threads} WHERE id = ? AND signalRunId IS NOT NULL) THEN ? ELSE ? END`;
      return {
        statements: [
          {
            sql: `${insert} ${target}, ?, ?, ?, ? WHERE 1 ${once}`,
            params: [message.id, queued ? 1 : 0, threadId, queuedId, pendingId, ...values],
          },
        ],
        result: () => 'accepted',
      };
    }
    return {
      statements: [
        { sql: `SELECT resourceId, signalRunId FROM ${threads} WHERE id = ?`, params: [threadId] },
        {
          sql: `${insert} ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM ${threads} WHERE id = ? AND resourceId = ? AND signalRunId = ?) ${once}`,
          params: [message.id, queued ? queuedId : pendingId, ...values, threadId, message.resourceId, toRunId],
        },
      ],
      result: ([found]) => {
        const thread = found![0];
        if (!thread || thread.resourceId !== message.resourceId) return 'thread-not-found';
        return thread.signalRunId === toRunId ? 'accepted' : 'run-closed';
      },
    };
  }

  #selectSignals(threadId: string, where: SqlCondition): Statement {
    return {
      sql: `SELECT id, content, role, type, createdAt,
          (SELECT resourceId FROM ${this.tables.threads} WHERE id = ?) AS threadResourceId
        FROM ${this.tables.messages} WHERE ${where.sql}`,
      params: [threadId, ...where.params],
    };
  }

  // eslint-disable-next-line require-yield -- one batch: both statements repeat the condition
  *claimSignals({
    threadId,
    runId,
    consumedIds,
  }: {
    threadId: string;
    runId: string;
    consumedIds: string[];
  }): TransactionBody<MastraDBMessage[]> {
    const isSignalRun = this.#isSignalRun(threadId, runId);
    const takenId = takenQueueThreadId(threadId);
    return {
      statements: [
        this.#moveSignals(pendingQueueThreadId(threadId), takenId, isSignalRun),
        this.#selectSignals(threadId, {
          sql: `thread_id = ? AND id NOT IN (SELECT value FROM json_each(?)) AND ${isSignalRun.sql}`,
          params: [takenId, JSON.stringify(consumedIds), ...isSignalRun.params],
        }),
      ],
      result: ([, claimed]) => toSignals(threadId, claimed!),
    };
  }

  closeSignalRun({
    threadId,
    runId,
    consumedIds,
    fenced,
  }: {
    threadId: string;
    runId: string;
    consumedIds: string[];
    fenced: boolean;
  }): Statement[] {
    const isSignalRun = this.#isSignalRun(threadId, runId);
    const takenId = takenQueueThreadId(threadId);
    const pendingId = pendingQueueThreadId(threadId);
    return [
      this.#deleteTaken(takenId, consumedIds, fenced ? isSignalRun : undefined),
      this.#moveSignals(takenId, pendingId, isSignalRun),
      this.#moveSignals(queuedQueueThreadId(threadId), pendingId, isSignalRun),
      // Last, because the statements before it read the run.
      {
        sql: `UPDATE ${this.tables.threads} SET signalRunId = NULL WHERE id = ? AND signalRunId = ?`,
        params: [threadId, runId],
      },
    ];
  }

  #deleteTaken(takenId: string, ids: string[], condition?: SqlCondition): Statement {
    return {
      sql: `DELETE FROM ${this.tables.messages} WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))${condition ? ` AND ${condition.sql}` : ''}`,
      params: [takenId, JSON.stringify(ids), ...(condition?.params ?? [])],
    };
  }

  // eslint-disable-next-line require-yield -- one statement
  *cancelSignals({
    threadId,
    ids,
    forRunId,
  }: {
    threadId: string;
    ids: string[];
    forRunId?: string;
  }): TransactionBody<string[]> {
    const { threads, messages } = this.tables;
    const heldByAnother = `EXISTS (SELECT 1 FROM ${threads} WHERE id = ? AND signalRunId IS NOT NULL AND signalRunId <> ?)`;
    return {
      statements: [
        {
          sql: `DELETE FROM ${messages} WHERE thread_id IN (?, ?) AND id IN (SELECT value FROM json_each(?))
            ${forRunId === undefined ? '' : `AND NOT ${heldByAnother}`} RETURNING id`,
          params: [
            pendingQueueThreadId(threadId),
            queuedQueueThreadId(threadId),
            JSON.stringify(ids),
            ...(forRunId === undefined ? [] : [threadId, forRunId]),
          ],
        },
      ],
      result: ([rows]) => {
        const deleted = new Set(rows!.map(row => row.id as string));
        return ids.filter(id => deleted.delete(id));
      },
    };
  }

  *listSignals(threadId: string): TransactionBody<MastraDBMessage[]> {
    const [rows] = (yield* read(
      this.#selectSignals(threadId, {
        sql: 'thread_id IN (?, ?)',
        params: [pendingQueueThreadId(threadId), queuedQueueThreadId(threadId)],
      }),
    )) as [Row[]];
    return answer(toSignals(threadId, rows));
  }

  *getSignalRun(threadId: string): TransactionBody<string | null> {
    const [[row]] = (yield* read(this.#readThread(threadId))) as [Row[]];
    return answer(typeof row?.signalRunId === 'string' ? row.signalRunId : null);
  }

  /** Every check comes before the first write, in the order of the contract, so a refusal has nothing to undo. */
  *admitSignalRun({
    threadId,
    resourceId,
    fence,
    predecessor,
    resume,
    inputIds,
  }: TryAdmitSignalRunArgs): TransactionBody<TryAdmitSignalRunResult> {
    const { threads, messages, fences } = this.tables;
    if (predecessor?.fence.runId === fence.runId) {
      throw new MastraError({
        id: createStorageErrorId(this.store, 'TRY_ADMIT_SIGNAL_RUN', 'INVALID_PREDECESSOR'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.USER,
        text: 'A run cannot be its own predecessor',
        details: { threadId, runId: fence.runId },
      });
    }
    const pendingId = pendingQueueThreadId(threadId);
    const takenId = takenQueueThreadId(threadId);
    const queuedId = queuedQueueThreadId(threadId);
    const consumedIds = predecessor?.consumedIds ?? [];
    const inputs = [...new Set(inputIds)];

    const readFence = (runId: string): Statement => ({
      sql: `SELECT generation, ownerId, retiredAt FROM ${fences} WHERE runId = ?`,
      params: [runId],
    });
    // The input rows that will be pending or queued once the predecessor's rows are given back.
    const available: Statement = {
      sql: `SELECT COUNT(*) AS n FROM ${messages} WHERE id IN (SELECT value FROM json_each(?)) AND (
          thread_id IN (?, ?) OR (? AND thread_id = ? AND id NOT IN (SELECT value FROM json_each(?)))
        )`,
      params: [JSON.stringify(inputs), pendingId, queuedId, predecessor ? 1 : 0, takenId, JSON.stringify(consumedIds)],
    };
    const [[own], [thread], [inputCount], [replaced] = []] = (yield* read(
      readFence(fence.runId),
      this.#readThread(threadId),
      available,
      ...(predecessor ? [readFence(predecessor.fence.runId)] : []),
    )) as [Row[], Row[], Row[], Row[]?];

    if (!own || own.retiredAt !== null || !matchesRunFence(toClaim(own), fence)) {
      throw new RunFenceConflictError(fence, 'tryAdmitSignalRun');
    }
    const notFound = () =>
      this.#threadNotFound('TRY_ADMIT_SIGNAL_RUN', `Thread ${threadId} not found for resource ${resourceId}`, {
        threadId,
        resourceId,
      });
    if (!thread) throw notFound();
    const holder = (thread.signalRunId as string | null) ?? null;
    // Before the resource check: a run may resume after its thread moved to another resource.
    if (holder === fence.runId) return answer({ acquired: true });
    if (thread.resourceId !== resourceId) throw notFound();
    if (holder !== (predecessor?.fence.runId ?? null) || (predecessor && !canRaise(replaced, predecessor.fence))) {
      return answer({ acquired: false, holder });
    }
    if (Number(inputCount!.n) < inputs.length) return answer({ acquired: false, holder, inputGone: true });

    return {
      guards: [
        {
          sql: `EXISTS (SELECT 1 FROM ${fences} WHERE runId = ? AND generation = ? AND ownerId = ? AND retiredAt IS NULL)`,
          params: [fence.runId, fence.generation, fence.ownerId],
        },
        {
          sql: `EXISTS (SELECT 1 FROM ${threads} WHERE id = ? AND resourceId = ? AND signalRunId IS ?)`,
          params: [threadId, resourceId, holder],
        },
        { sql: `(${available.sql}) = ?`, params: [...available.params, inputs.length] },
        ...(predecessor
          ? [
              {
                sql: `(SELECT json_array(generation, ownerId) FROM ${fences} WHERE runId = ?) IS (
                  CASE WHEN ? THEN json_array(CAST(? AS INTEGER), ?) END)`,
                params: [
                  predecessor.fence.runId,
                  replaced ? 1 : 0,
                  replaced ? Number(replaced.generation) : null,
                  replaced ? String(replaced.ownerId) : null,
                ],
              },
            ]
          : []),
      ],
      statements: [
        ...(predecessor
          ? [
              raiseFence(fences, predecessor.fence),
              this.#deleteTaken(takenId, consumedIds),
              this.#moveSignals(takenId, pendingId),
            ]
          : []),
        this.#moveSignals(queuedId, pendingId),
        { sql: `UPDATE ${threads} SET signalRunId = ? WHERE id = ?`, params: [fence.runId, threadId] },
        ...(resume ? [this.#moveSignals(pendingId, queuedId)] : []),
        {
          sql: `UPDATE ${messages} SET thread_id = ? WHERE thread_id IN (?, ?) AND id IN (SELECT value FROM json_each(?))`,
          params: [takenId, pendingId, queuedId, JSON.stringify(inputs)],
        },
      ],
      result: () => ({ acquired: true }),
    };
  }
}

function toClaim(row: Row): { generation: number; ownerId: string } {
  return { generation: Number(row.generation), ownerId: String(row.ownerId) };
}

/** Whether `raiseRunFence` would accept `fence` over the stored one. */
function canRaise(stored: Row | undefined, fence: RunFence): boolean {
  return !stored || Number(stored.generation) < fence.generation || matchesRunFence(toClaim(stored), fence);
}

function raiseFence(fences: string, fence: RunFence): Statement {
  return {
    sql: `INSERT INTO ${fences} (runId, generation, ownerId) VALUES (?, ?, ?)
      ON CONFLICT(runId) DO UPDATE SET generation = excluded.generation, ownerId = excluded.ownerId, retiredAt = NULL`,
    params: [fence.runId, fence.generation, fence.ownerId],
  };
}
