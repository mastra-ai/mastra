import type {
  ThreadExecution,
  ThreadExecutionCurrent,
  ThreadExecutionLookup,
  ThreadExecutionTransitionInput,
  ThreadExecutionTransitionResult,
} from '@internal/core/memory';
import type { MastraMessageContentV2 } from '../../../agent';
import { ErrorCategory, ErrorDomain, MastraError } from '../../../error';
import type { MastraDBMessage, StorageThreadType } from '../../../memory/types';
import type { RunFence } from '../../run-fencing';
import { runFencingNotSupportedError } from '../../run-fencing';
import type {
  StorageResourceType,
  ThreadOrderBy,
  ThreadSortDirection,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageOrderBy,
  StorageCloneThreadInput,
  StorageCloneThreadOutput,
  StorageCopyThreadOutput,
  ObservationalMemoryRecord,
  ObservationalMemoryHistoryOptions,
  CreateObservationalMemoryInput,
  UpdateActiveObservationsInput,
  UpdateActiveObservationsResult,
  UpdateBufferedObservationsInput,
  UpdateBufferedObservationsResult,
  UpdateBufferedReflectionInput,
  SwapBufferedToActiveInput,
  SwapBufferedToActiveResult,
  SwapBufferedReflectionToActiveInput,
  CreateReflectionGenerationInput,
  UpdateObservationalMemoryConfigInput,
} from '../../types';
import { StorageDomain } from '../base';

function observationalMemoryNotSupportedError(adapter: string): MastraError {
  return new MastraError({
    id: 'MASTRA_STORAGE_OBSERVATIONAL_MEMORY_NOT_SUPPORTED',
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.USER,
    text:
      `Observational memory is enabled, but the storage adapter ${adapter} does not support it. ` +
      'Use a storage adapter that supports observational memory, or disable observational memory.',
    details: { adapter },
  });
}

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type PendingSignalEnqueueResult = 'accepted' | 'run-closed' | 'thread-not-found';

export type {
  ThreadExecution,
  ThreadExecutionCurrent,
  ThreadExecutionLookup,
  ThreadExecutionTransitionInput,
  ThreadExecutionTransitionResult,
};

function pendingSignalsNotSupportedError(adapterName: string): Error {
  return new Error(`Pending agent signals are not supported by this storage adapter (${adapterName}).`);
}

function threadAdmissionNotSupportedError(adapterName: string): Error {
  return new Error(`Thread admission is not supported by this storage adapter (${adapterName}).`);
}

// Constants for metadata key validation
const SAFE_METADATA_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_METADATA_KEY_LENGTH = 128;
const DISALLOWED_METADATA_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export abstract class MemoryStorage extends StorageDomain {
  /**
   * Whether this storage adapter supports Observational Memory.
   * Adapters that implement OM methods should set this to true.
   * Defaults to false for backwards compatibility with custom adapters.
   */
  readonly supportsObservationalMemory?: boolean = false;

  /** Supports groupId, generation bounds, and ordering in OM history queries. */
  readonly supportsObservationalMemoryHistorySearch?: boolean = false;

  /**
   * Whether this adapter's `updateThread` treats an omitted `title`/`metadata`
   * as "leave that column untouched" (partial update).
   *
   * Adapters compiled before partial updates existed require both fields and
   * may write `NULL` into the title column when it is omitted. They won't set
   * this flag, so `patchThread` backfills the current title for them.
   * Adapters that implement partial updates must set this to true.
   */
  readonly supportsPartialThreadUpdate?: boolean = false;

  /** Whether `listThreads` loads and sorts all matching threads before slicing a page. */
  readonly listThreadsPaginatesInMemory?: boolean = false;

  /**
   * Whether this adapter implements `mergeResourceWorkingMemory` as an atomic
   * read-merge-write that is safe across processes.
   */
  readonly supportsAtomicWorkingMemoryMerge?: boolean = false;

  /**
   * Whether this adapter keeps pending agent signals in the messages table and
   * implements `setSignalRun`, `getSignalRun`, `enqueuePendingSignal`,
   * `claimPendingSignals`, `closeSignalRun`, `cancelPendingSignals` and
   * `listPendingSignals`, including `queued: true` on `enqueuePendingSignal`.
   * Adapters that set it must pass the pending-signals conformance suite.
   * @experimental
   */
  readonly supportsPendingSignals?: boolean = false;

  /**
   * Whether every process of a deployment reads and writes the same pending
   * signal rows. Defaults to `supportsPendingSignals`. An adapter whose rows
   * live in one process must override it to return false.
   * @experimental
   */
  get pendingSignalsSharedAcrossProcesses(): boolean {
    return !!this.supportsPendingSignals;
  }

  /**
   * Whether this adapter implements `getThreadExecution`,
   * `transitionThreadExecution` and the `execution` argument of
   * `claimPendingSignals`, with reads that see every committed transition.
   * Requires `supportsPendingSignals`. Adapters that set it must pass the
   * thread admission conformance suite.
   * @experimental
   */
  readonly supportsThreadAdmission?: boolean = false;

  private threadMetadataUpdateQueues = new Map<string, Promise<void>>();

  constructor() {
    super({
      component: 'STORAGE',
      name: 'MEMORY',
    });
  }

  abstract getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null>;

  /**
   * Whether this adapter implements run fencing: `raiseRunFence`,
   * `retireRunFence`, and rejecting the writes listed below when their fence is no longer the run's
   * current fence, atomically with the write. A write's fence is its `fence`
   * argument, otherwise the one `resolveRunFence()` returns.
   *
   * Fenced: `saveThread`, `updateThread`, `patchThread`,
   * `updateThreadMetadata`, `saveMessages`, `updateMessages`,
   * `deleteMessages` and `updateResource`. Observational memory writes that
   * change observations or reflections, and `mergeResourceWorkingMemory` on
   * adapters that set `supportsAtomicWorkingMemoryMerge`, are fenced through
   * `resolveRunFence()` only.
   *
   * Not fenced: `deleteThread`, `copyThread`, `cloneThread`,
   * `updateThreadResourceId`, `saveResource`, and observational memory flags,
   * pending token counts and record initialization.
   *
   * Memory fences are raised only for runs claimed in a workflows store that
   * supports run fencing, so supporting it here has no effect on its own.
   *
   * A rejected write throws a `RunFenceConflictError` itself, not wrapped in
   * another error, and writes nothing.
   *
   * Adapters that return true must pass the run-fencing conformance suite.
   * An adapter that has to probe its backend to know returns a promise, and
   * rejects when the probe fails: it must never answer false and later true.
   */
  supportsRunFencing(): boolean | Promise<boolean> {
    return false;
  }

  /**
   * Make `fence` the run's current fence in this domain, unless the domain
   * already holds a newer generation for the run. Returns whether `fence` is
   * current afterwards. Called once a run is claimed in the workflows domain,
   * so that writes from older claims are rejected here too. Clears the
   * fence's `retiredAt` whenever it writes, so a fence raised again is not
   * pruned while its execution runs.
   */
  async raiseRunFence(_fence: RunFence): Promise<boolean> {
    throw runFencingNotSupportedError('memory', this.constructor.name);
  }

  /**
   * Mark `fence` as retired once the execution holding it has settled, by
   * setting `retiredAt` from the store's clock. Only takes effect while
   * `fence` is still the run's current fence, so a late retire cannot mark a
   * newer execution's fence. Returns whether it took effect. Retiring does not
   * change which writes are accepted; it only makes the fence eligible for
   * `memory.runFences` retention.
   */
  async retireRunFence(_fence: RunFence): Promise<boolean> {
    throw runFencingNotSupportedError('memory', this.constructor.name);
  }

  abstract saveThread({ thread, fence }: { thread: StorageThreadType; fence?: RunFence }): Promise<StorageThreadType>;

  /**
   * Update a thread's title and/or metadata.
   *
   * `title` and `metadata` are each optional and independent: omitting one
   * leaves that column untouched rather than blanking it. Callers that only
   * need to change metadata (working memory, for example) must omit `title`
   * instead of reading the thread and passing its title back, because a title
   * generated between that read and this write would be silently overwritten.
   */
  abstract updateThread({
    id,
    title,
    metadata,
    fence,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageThreadType>;

  /**
   * Partial-update a thread's title and/or metadata, tolerating adapters that
   * predate partial `updateThread` support.
   *
   * Adapters that declare `supportsPartialThreadUpdate` receive the arguments
   * as-is (omitted fields are left untouched). For legacy adapters — whose
   * `updateThread` writes both columns unconditionally and would blank or
   * `NULL` an omitted title — the current values are read and backfilled
   * first. That restores the legacy adapter's previous behavior (including
   * its title-clobbering race) instead of crashing on a NOT NULL constraint.
   *
   * Callers that only change metadata should use this instead of calling
   * `updateThread` directly.
   */
  async patchThread({
    id,
    title,
    metadata,
    fence,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageThreadType> {
    if (!this.supportsPartialThreadUpdate && (title === undefined || metadata === undefined)) {
      const existing = await this.getThreadById({ threadId: id });
      if (existing) {
        title = title ?? existing.title ?? '';
        metadata = metadata ?? existing.metadata ?? {};
      }
    }
    return this.updateThread({
      id,
      ...(title !== undefined ? { title } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(fence ? { fence } : {}),
    });
  }

  /**
   * Serializes a metadata read-modify-write for one thread within this storage instance.
   * Transaction-capable adapters may override this to provide cross-process atomicity.
   */
  async updateThreadMetadata({
    id,
    resourceId,
    update,
    fence,
  }: {
    id: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    fence?: RunFence;
  }): Promise<StorageThreadType | null> {
    const previous = this.threadMetadataUpdateQueues.get(id) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.threadMetadataUpdateQueues.set(id, current);

    await previous.catch(() => {});
    try {
      const thread = await this.getThreadById({ threadId: id, resourceId });
      if (!thread) return null;
      const metadata = update(thread);
      return metadata ? await this.patchThread({ id, metadata, ...(fence ? { fence } : {}) }) : thread;
    } finally {
      release();
      if (this.threadMetadataUpdateQueues.get(id) === current) this.threadMetadataUpdateQueues.delete(id);
    }
  }

  abstract deleteThread({ threadId }: { threadId: string }): Promise<void>;

  abstract listMessages(args: StorageListMessagesInput): Promise<StorageListMessagesOutput>;

  /**
   * List messages by resource ID only (across all threads).
   * Used by Observational Memory and LongMemEval for resource-scoped queries.
   *
   * @param args - Resource ID and pagination/filtering options
   * @returns Paginated list of messages for the resource
   */
  async listMessagesByResourceId(_args: StorageListMessagesByResourceIdInput): Promise<StorageListMessagesOutput> {
    throw new Error(
      `Resource-scoped message listing is not implemented by this storage adapter (${this.constructor.name}). ` +
        `Use an adapter that supports Observational Memory (pg, libsql, mongodb, convex) or disable observational memory.`,
    );
  }

  abstract listMessagesById({ messageIds }: { messageIds: string[] }): Promise<{ messages: MastraDBMessage[] }>;

  abstract saveMessages(args: {
    messages: MastraDBMessage[];
    fence?: RunFence;
  }): Promise<{ messages: MastraDBMessage[] }>;

  abstract updateMessages(args: {
    messages: (Partial<Omit<MastraDBMessage, 'createdAt'>> & {
      id: string;
      content?: { metadata?: MastraMessageContentV2['metadata']; content?: MastraMessageContentV2['content'] };
    })[];
    fence?: RunFence;
  }): Promise<MastraDBMessage[]>;

  async deleteMessages(_messageIds: string[], _options?: { fence?: RunFence }): Promise<void> {
    throw new Error(
      `Message deletion is not supported by this storage adapter (${this.constructor.name}). ` +
        `The deleteMessages method needs to be implemented in the storage adapter.`,
    );
  }

  // ============================================
  // Pending Agent Signals
  //
  // A queued signal is the signal's message row, stored with no `resourceId`
  // under a reserved thread id (see `queue-thread.ts`). The thread id is the
  // row's state. For a thread T:
  // - pending: under `pendingQueueThreadId(T)`, sent and not taken.
  // - taken: under `takenQueueThreadId(T)`, taken by a run of T and not yet
  //   saved or given back by a close of T's signal run.
  // - queued: under `queuedQueueThreadId(T)`, sent with `queued` while T had a
  //   signal run, and not claimable until that run closes or another run
  //   replaces it, which moves the row to pending.
  // - message: under T, saved like any other message.
  // Taken rows belong to T, not to the run that took them. The thread lease
  // lets one run of T take signals at a time; a second live run taking on T
  // is a bug outside storage, and nothing here guards against it. So a claim
  // by T's signal run also returns rows that an earlier run took and never
  // closed. The thread row records T's signal run, the only run allowed to
  // insert for a run or claim. A signal sent to T belongs to T whatever
  // resource its message named.
  //
  // Rules for the existing methods:
  // - `saveMessages` saves an existing id under the given thread, as for any
  //   message. A row moved from one of T's reserved ids into T takes the saved
  //   message's `createdAt`.
  // - Reads by thread or by resource never match a queued row. Reads by
  //   message id, `listMessages` include targets among them, return whatever
  //   row has the id; an include without a resource also returns the other
  //   rows under the same reserved id as its neighbors.
  // - `updateMessages` treats a queued row as a missing id.
  // - `deleteMessages` deletes nothing for a queued row's id;
  //   `cancelPendingSignals` removes a pending signal.
  // - `copyThread` and `cloneThread` copy only T's rows. The copy has no
  //   signal run.
  // - `updateThreadResourceId` moves T's rows; queued rows carry no resource.
  // - `deleteThread` deletes T's pending, taken and queued rows and its signal run.
  // - `saveThread`, `copyThread` and `cloneThread` (target id),
  //   `saveMessages`, `updateMessages` (a `threadId` in an update) and
  //   `listMessages` reject a thread id that starts with
  //   `QUEUE_THREAD_PREFIX` (`assertNotQueueThreadId`). `deleteThread` given
  //   such an id changes nothing, as for a thread that does not exist.
  // - The signal run survives `saveThread` and `updateThread`.
  // - On adapters with `supportsThreadAdmission`, the signal run can carry a
  //   `ThreadExecution`, which follows the same rules as the signal run, and
  //   `updateThreadResourceId` rejects a move while the thread has one.
  //
  // Every method below rejects a reserved thread id and changes no thread's
  // `updatedAt`. Each change to a row is an update of its thread id or its
  // delete, so a store needs no transaction across rows for it.
  //
  // `enqueuePendingSignal` with `toRunId`, `claimPendingSignals`,
  // `closeSignalRun` and `cancelPendingSignals` with `forRunId` are
  // linearizable with respect to the thread's signal run: each takes effect at
  // one instant between its call and its return. An
  // insert accepted for a run is visible to every close or list that starts
  // after the insert or that run's close returned, and a claim never takes
  // rows for a run whose close has completed.
  //
  // Rows are returned ordered by `createdAt`, then by `id` in code unit order,
  // in the shape message reads return. Their `threadId` is T and their
  // `resourceId` is the thread's current one.
  //
  // Deliberate limits of this layout:
  // - Delivery after an unsettled end is at least once. A run whose close
  //   failed or never ran leaves its taken rows, and the next claim by T's
  //   signal run returns them, including a transient signal or a failed
  //   turn's signal that the ended run already gave to its model. A row marked
  //   with its run would stay out of reach until T is deleted when that run
  //   never closes.
  // - A signal saved inside a step whose state write then fails is a message
  //   of T, so the retried step's claim does not return it and history holds
  //   it once. Telling it apart needs a per-run mark on a saved message row.
  // - Message and signal ids are assumed unique. A close deletes taken rows by
  //   the ids in `consumedIds`, and `deleteMessages` and `updateMessages`
  //   decide from a read and then write by id. When an id is deleted and sent
  //   again as a signal, a late repeated close of the earlier run, or a delete
  //   or update between its read and its write, can act on the new row. The
  //   close's delete would need a per-run mark on the row or a prefix test in
  //   SQL to tell them apart, and the layout has neither. A delete or update
  //   could test the thread id it read, but would then skip a write that races
  //   an ordinary move of the message to another thread, so it writes by id.
  // - No store filters queued rows out of reads by message id. A caller that
  //   must not treat one as a message checks
  //   `isQueueThreadId(message.threadId)`, as `dbMessagesToStateSignals` does.
  // ============================================

  /**
   * Record `runId` as the thread's signal run, replacing any previous one.
   * When the recorded run is not `runId`, none included, the thread's queued
   * rows move to pending, since the run they waited for is gone. Recording
   * the same run again leaves them queued. Changes no message.
   * Records nothing when the thread does not exist. The recorded run carries
   * no `ThreadExecution`.
   * @experimental
   */
  async setSignalRun(_args: { threadId: string; runId: string }): Promise<void> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * The thread's signal run, or null when it has none or the thread does not exist.
   * @experimental
   */
  async getSignalRun(_args: { threadId: string }): Promise<string | null> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * Insert `message` as a pending row. `message` needs a `threadId` and a
   * `resourceId`; without either the call rejects.
   *
   * With `toRunId`, in this order:
   * - `thread-not-found` when the thread does not exist or its `resourceId`
   *   differs from the message's;
   * - `run-closed` when the thread's signal run is not `toRunId`.
   *
   * Without `toRunId` the thread need not exist, and is read only for `queued`. The row
   * belongs to whichever run becomes the signal run of a thread with that id.
   *
   * Then, when a row with the message's id exists under any thread id,
   * nothing is written. Otherwise the row is inserted as pending with the
   * message's `createdAt` and without its `resourceId`. Both cases answer
   * `accepted`.
   *
   * With `queued`, the row is inserted as queued when the thread has a
   * signal run, and as pending otherwise. A queued row is not claimed; it
   * moves to pending when that run closes or another run replaces it, so it
   * waits for the run in flight to end.
   * @experimental
   */
  async enqueuePendingSignal(_args: {
    message: MastraDBMessage;
    toRunId?: string;
    queued?: boolean;
  }): Promise<PendingSignalEnqueueResult> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * When the thread's signal run is `runId`: move the thread's pending rows
   * to taken, then return every taken row of the thread except the ids in
   * `consumedIds`. Taken rows belong to the thread, so this includes rows an
   * earlier run took and never closed, those it consumed among them. Saved
   * rows are messages and are not returned.
   * Otherwise, including for a missing thread, return nothing and change
   * nothing. Does not change any `createdAt`.
   *
   * With `execution` (on adapters with `supportsThreadAdmission`), the thread's
   * execution must also equal it in full, so a stale segment of the same run
   * takes nothing. `execution.runId` must be `runId`.
   * @experimental
   */
  async claimPendingSignals(_args: {
    threadId: string;
    runId: string;
    consumedIds: string[];
    execution?: ThreadExecution;
  }): Promise<MastraDBMessage[]> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * Delete the thread's taken rows whose id is in `consumedIds`. A consumed
   * id never names a queued row: a run consumes a row by claiming it or by
   * starting with it, a claim never returns a queued row, and a run that
   * keeps its signals here named itself the signal run through
   * `setSignalRun` before it started, which made the thread's queued rows
   * pending. Then, if the
   * thread's signal run is still `runId`, move its other taken rows and its
   * queued rows to pending and clear the signal run. A close that comes after another run
   * became the signal run deletes only what it consumed and leaves the other
   * taken rows to that run. Pending rows and messages are untouched. The
   * delete goes by id, so repeating a close changes nothing while no consumed
   * id is sent again. Clearing the signal run also clears its
   * `ThreadExecution`. Runs admitted through `transitionThreadExecution`
   * close through it instead, which rejects a stale close entirely.
   * @experimental
   */
  async closeSignalRun(_args: { threadId: string; runId: string; consumedIds: string[] }): Promise<void> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * Delete the thread's pending and queued rows named in `ids`. Taken rows,
   * messages and unknown ids are skipped. Returns the ids deleted, in the order given.
   *
   * With `forRunId`, the caller acts for that run: when the thread's signal
   * run is another run, nothing is deleted and nothing is returned. When it
   * is `forRunId`, or the thread has no signal run, the call behaves as
   * without it.
   * @experimental
   */
  async cancelPendingSignals(_args: { threadId: string; ids: string[]; forRunId?: string }): Promise<string[]> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  /**
   * The thread's pending and queued rows. Without a thread row, they carry no
   * `resourceId`.
   * @experimental
   */
  async listPendingSignals(_args: { threadId: string }): Promise<MastraDBMessage[]> {
    throw pendingSignalsNotSupportedError(this.constructor.name);
  }

  // ============================================
  // Thread admission
  //
  // A `ThreadExecution` marks the thread's signal run as admitted: one
  // execution per thread, replaced only by a compare-and-set against the
  // exact execution the caller saw. It is stored beside the signal run and is
  // only valid while its `runId` is the signal run, so a writer that only
  // knows `setSignalRun` and `closeSignalRun` leaves a `legacy` or `idle`
  // thread, never a stale managed one. Reads go to the primary. The marker
  // never appears in thread reads or metadata; `saveThread` and
  // `updateThread` keep it, `deleteThread` removes it, and `copyThread` and
  // `cloneThread` do not copy it.
  // ============================================

  /**
   * The thread's signal run and execution, read from the primary.
   * With `resourceId`, a thread of another resource answers
   * `resource-mismatch`.
   * @experimental
   */
  async getThreadExecution(_args: { threadId: string; resourceId?: string }): Promise<ThreadExecutionLookup> {
    throw threadAdmissionNotSupportedError(this.constructor.name);
  }

  /**
   * Atomically replace the thread's execution `expected` with `next`, in one
   * transaction that locks the thread row only for its duration. Never
   * creates the thread.
   *
   * - `thread-not-found` / `resource-mismatch` when the thread is missing or
   *   belongs to another resource. Nothing changes.
   * - `applied` with `changed: false` when the thread already has `next`
   *   (an idle thread for a null `next`). Nothing changes, so sending a
   *   transition again after a lost response does not settle or promote rows
   *   twice. A late close also sees an idle thread: `changed: false` does not
   *   establish ownership or authorize publishing a terminal event, and it
   *   does not prove this call's `consumedIds` were settled: they were only
   *   if an earlier attempt of the same transition committed.
   * - `conflict` with the current state when it is not `expected`, compared
   *   in full. A `legacy` signal run never matches. Nothing changes, so a
   *   stale close deletes none of the rows its successor took.
   * - Otherwise `applied` with `changed: true`:
   *   - When the signal run changes (start from idle, replacement, close),
   *     queued rows move to pending.
   *   - When a run is closed (`next` null) or replaced by another run, taken
   *     rows in `consumedIds` are deleted and the other taken rows move to
   *     pending.
   *   - A transition of the same run (park, resume, new generation) changes
   *     only the execution; queued rows keep waiting.
   *
   * Does not change the thread's `updatedAt`.
   * @experimental
   */
  async transitionThreadExecution(_args: ThreadExecutionTransitionInput): Promise<ThreadExecutionTransitionResult> {
    throw threadAdmissionNotSupportedError(this.constructor.name);
  }

  /**
   * Save `thread` only if no thread has its id, in one atomic write, so two
   * callers creating the same thread never overwrite each other. Returns the
   * stored thread and whether this call created it. An existing thread is
   * returned unchanged, whatever its resource: the caller authorizes it.
   * Required on adapters with `supportsThreadAdmission`.
   * @experimental
   */
  async createThreadIfAbsent(_args: {
    thread: StorageThreadType;
  }): Promise<{ thread: StorageThreadType; created: boolean }> {
    throw threadAdmissionNotSupportedError(this.constructor.name);
  }

  /**
   * List threads with optional filtering by resourceId and metadata.
   *
   * @param args - Filter, pagination, and ordering options
   * @param args.filter - Optional filters for resourceId and/or metadata
   * @param args.filter.resourceId - Optional resource ID to filter by
   * @param args.filter.metadata - Optional metadata key-value pairs to filter by (AND logic)
   * @returns Paginated list of threads matching the filters
   */
  abstract listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput>;

  /**
   * Copy a thread and its messages to a new independent thread without returning
   * the message payloads. Adapters should copy rows inside the store (e.g.
   * `INSERT … SELECT`) or stream them in pages so the whole thread never sits on
   * the Node heap. The new thread carries clone metadata in its metadata field.
   *
   * Adapters that only override `cloneThread` get this for free; the payloads it
   * returns are discarded.
   *
   * @param args - Clone configuration options
   * @returns The newly created thread and the source→new message id map
   */
  async copyThread(args: StorageCloneThreadInput): Promise<StorageCopyThreadOutput> {
    if (this.cloneThread !== MemoryStorage.prototype.cloneThread) {
      const { thread, messageIdMap } = await this.cloneThread(args);
      return { thread, messageIdMap };
    }
    throw new Error(
      `Thread cloning is not implemented by this storage adapter (${this.constructor.name}). ` +
        `The copyThread method needs to be implemented in the storage adapter.`,
    );
  }

  /**
   * Clone a thread and its messages to create a new independent thread and return
   * the cloned messages. Defaults to `copyThread` followed by reading the new
   * thread's messages back, so adapters only need to implement `copyThread`.
   *
   * @param args - Clone configuration options
   * @returns The newly created thread and the cloned messages
   */
  async cloneThread(args: StorageCloneThreadInput): Promise<StorageCloneThreadOutput> {
    if (this.copyThread === MemoryStorage.prototype.copyThread) {
      throw new Error(
        `Thread cloning is not implemented by this storage adapter (${this.constructor.name}). ` +
          `The copyThread method needs to be implemented in the storage adapter.`,
      );
    }
    const { thread, messageIdMap } = await this.copyThread(args);
    const { messages } = await this.listMessages({
      threadId: thread.id,
      resourceId: thread.resourceId,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    return { thread, clonedMessages: messages, messageIdMap };
  }

  /**
   * Reassign a thread and all of its messages to a different resource.
   *
   * Unlike a plain `saveThread`, this preserves the thread's `createdAt` and moves the
   * `resourceId` of every message row so the thread and its history stay consistent under
   * the new owner. Same-resource calls are a no-op. Callers are responsible for authorizing
   * the reassignment; this method performs no ownership checks. Adapters with
   * `supportsThreadAdmission` reject a move while the thread has a
   * `ThreadExecution`.
   *
   * @param args.threadId - The thread to reassign.
   * @param args.resourceId - The resource that should own the thread after the call.
   * @returns The updated thread.
   */
  async updateThreadResourceId({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId: string;
  }): Promise<StorageThreadType> {
    const thread = await this.getThreadById({ threadId });
    if (!thread) {
      throw new Error(`Thread "${threadId}" not found`);
    }

    if (thread.resourceId === resourceId) {
      return thread;
    }

    const updatedThread = await this.saveThread({
      thread: {
        ...thread,
        resourceId,
        createdAt: thread.createdAt,
        updatedAt: new Date(),
      },
    });

    // The base class has no cross-table transaction primitive, so move the messages after
    // the thread and compensate on failure. Adapters whose `updateMessages` is not atomic
    // per-batch can fail mid-way, leaving some rows already moved to the new resource. On any
    // failure we revert the thread to its original owner AND restore every message we moved
    // back to its original resource, so the transfer fails closed with no split ownership
    // (thread ownership is what gates access).
    let messagesToMove: { id: string; originalResourceId?: string }[] = [];
    try {
      const { messages } = await this.listMessages({ threadId, perPage: false });
      messagesToMove = messages
        .filter(message => message.resourceId !== resourceId)
        .map(message => ({ id: message.id, originalResourceId: message.resourceId }));
      if (messagesToMove.length > 0) {
        await this.updateMessages({
          messages: messagesToMove.map(message => ({ id: message.id, resourceId })),
        });
      }
    } catch (error) {
      // Run both compensations independently so a failure in one does not skip the other,
      // and track whether compensation fully succeeded. If any part of the rollback fails
      // we surface an explicit incomplete-compensation error instead of silently logging,
      // so the caller knows thread and message ownership may be split and can reconcile.
      const compensationErrors: unknown[] = [];

      try {
        await this.saveThread({
          thread: { ...thread, createdAt: thread.createdAt, updatedAt: thread.updatedAt },
        });
      } catch (threadRollbackError) {
        compensationErrors.push(threadRollbackError);
        this.logger?.error?.(
          `Failed to revert thread ownership after a failed thread transfer for thread "${threadId}". ` +
            `The thread may remain under resource "${resourceId}".`,
          threadRollbackError,
        );
      }

      // Restore only the messages that actually landed on the new resource before the failure.
      // Re-listing lets non-atomic adapters that applied a partial batch be reconciled precisely,
      // and avoids touching messages that never moved (so a failure that moved nothing does not
      // produce a false split-ownership report). We retain EVERY original ownership value,
      // including undefined/empty (legacy or agent-less rows), so an unscoped original can be
      // detected during rollback.
      const originalResourceById = new Map(messagesToMove.map(message => [message.id, message.originalResourceId]));
      try {
        const { messages: currentMessages } = await this.listMessages({ threadId, perPage: false });
        const movedMessages = currentMessages.filter(
          message => originalResourceById.has(message.id) && message.resourceId === resourceId,
        );
        // A restorable message has a non-empty original resource we can write back via updateMessages.
        const messagesToRestore = movedMessages
          .filter(message => {
            const originalResourceId = originalResourceById.get(message.id);
            return typeof originalResourceId === 'string' && originalResourceId.length > 0;
          })
          .map(message => ({ id: message.id, resourceId: originalResourceById.get(message.id) as string }));
        if (messagesToRestore.length > 0) {
          await this.updateMessages({ messages: messagesToRestore });
        }
        // Messages whose original resource was undefined/empty cannot be written back to an unscoped
        // value through updateMessages, so if any such row actually moved it stays under the
        // destination resource. Report this rather than dropping it silently.
        const unrestorableCount = movedMessages.filter(message => {
          const originalResourceId = originalResourceById.get(message.id);
          return !(typeof originalResourceId === 'string' && originalResourceId.length > 0);
        }).length;
        if (unrestorableCount > 0) {
          compensationErrors.push(
            new Error(
              `${unrestorableCount} message(s) for thread "${threadId}" had no original resource owner and could not be ` +
                `reverted from resource "${resourceId}".`,
            ),
          );
        }
      } catch (messageRollbackError) {
        compensationErrors.push(messageRollbackError);
        this.logger?.error?.(
          `Failed to restore message ownership after a failed thread transfer for thread "${threadId}". ` +
            `Some messages may remain under resource "${resourceId}".`,
          messageRollbackError,
        );
      }

      if (compensationErrors.length > 0) {
        throw new Error(
          `Thread transfer for thread "${threadId}" failed and could not be fully rolled back, so thread and ` +
            `message ownership may be split between the original resource and "${resourceId}". Reconcile the ` +
            `thread and its messages manually. Original cause: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }

      throw error;
    }

    return updatedThread;
  }

  async getResourceById(_: { resourceId: string }): Promise<StorageResourceType | null> {
    throw new Error(
      `Resource working memory is not implemented by this storage adapter (${this.constructor.name}). ` +
        `This is likely a bug - all Mastra storage adapters should implement resource support. ` +
        `Please report this issue at https://github.com/mastra-ai/mastra/issues`,
    );
  }

  async saveResource(_: { resource: StorageResourceType }): Promise<StorageResourceType> {
    throw new Error(
      `Resource working memory is not implemented by this storage adapter (${this.constructor.name}). ` +
        `This is likely a bug - all Mastra storage adapters should implement resource support. ` +
        `Please report this issue at https://github.com/mastra-ai/mastra/issues`,
    );
  }

  async updateResource(_: {
    resourceId: string;
    workingMemory?: string;
    metadata?: Record<string, unknown>;
    fence?: RunFence;
  }): Promise<StorageResourceType> {
    throw new Error(
      `Resource working memory is not implemented by this storage adapter (${this.constructor.name}). ` +
        `This is likely a bug - all Mastra storage adapters should implement resource support. ` +
        `Please report this issue at https://github.com/mastra-ai/mastra/issues`,
    );
  }

  /**
   * Atomically replaces a resource's working memory with `merge(existing)`.
   * The read and write happen under a lock held across processes, so concurrent
   * merges never lose each other's changes. Creates the resource if missing.
   * Adapters that support this must set `supportsAtomicWorkingMemoryMerge`.
   */
  async mergeResourceWorkingMemory(_: {
    resourceId: string;
    merge: (existing: string | undefined) => string;
  }): Promise<StorageResourceType> {
    throw new Error(`Atomic working memory merge is not supported by this storage adapter (${this.constructor.name}).`);
  }

  protected parseOrderBy(
    orderBy?: StorageOrderBy,
    defaultDirection: ThreadSortDirection = 'DESC',
  ): { field: ThreadOrderBy; direction: ThreadSortDirection } {
    return {
      field: orderBy?.field && orderBy.field in THREAD_ORDER_BY_SET ? orderBy.field : 'createdAt',
      direction:
        orderBy?.direction && orderBy.direction in THREAD_THREAD_SORT_DIRECTION_SET
          ? orderBy.direction
          : defaultDirection,
    };
  }

  // ============================================
  // Observational Memory Methods
  // ============================================

  /**
   * Get the current observational memory record for a thread/resource.
   * Returns the most recent active record.
   */
  async getObservationalMemory(
    _threadId: string | null,
    _resourceId: string,
  ): Promise<ObservationalMemoryRecord | null> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Get observational memory history (previous generations).
   * Returns records in reverse chronological order (newest first).
   */
  async getObservationalMemoryHistory(
    _threadId: string | null,
    _resourceId: string,
    _limit?: number,
    _options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Create a new observational memory record.
   * Called when starting observations for a new thread/resource.
   */
  async initializeObservationalMemory(_input: CreateObservationalMemoryInput): Promise<ObservationalMemoryRecord> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Update active observations.
   * Called when observations are created and immediately activated (no buffering).
   *
   * Adapters that implement {@link commitActiveObservations} throw here when the write is not
   * applied, so a caller that only awaits this method can't mistake a rejected write for a
   * committed one. Use {@link commitActiveObservations} to get the outcome instead.
   */
  async updateActiveObservations(_input: UpdateActiveObservationsInput): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Write active observations and report whether they were written.
   *
   * Never writes to a superseded record (`{ applied: false, reason: 'retired' }`), and when
   * `expectedActiveObservations` is given, writes only if the stored text still equals it
   * (`{ applied: false, reason: 'conflict' }` otherwise). The cursor never moves backward.
   *
   * The default delegates to {@link updateActiveObservations} and reports the write as applied,
   * which keeps adapters that predate this method working unchanged.
   */
  async commitActiveObservations(input: UpdateActiveObservationsInput): Promise<UpdateActiveObservationsResult> {
    await this.updateActiveObservations(input);
    return { applied: true };
  }

  // ============================================
  // Buffering Methods (for async observation/reflection)
  // These methods support async buffering when `bufferTokens` is configured.
  // ============================================

  /**
   * Update buffered observations.
   * Called when observations are created asynchronously via `bufferTokens`.
   *
   * Use {@link appendBufferedObservations} to learn where the chunk was stored, or whether it
   * was skipped.
   */
  async updateBufferedObservations(_input: UpdateBufferedObservationsInput): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Append a buffered observation chunk and report where it was stored.
   *
   * Appends to the head generation (a superseded `id` is redirected to the head). Skips the
   * append when the head already holds a chunk with the same `cycleId` or the chunk is wholly
   * covered by the head's cursor; see {@link UpdateBufferedObservationsResult}.
   *
   * The default delegates to {@link updateBufferedObservations} and reports the chunk as stored
   * on `input.id`, which keeps adapters that predate this method working unchanged.
   */
  async appendBufferedObservations(input: UpdateBufferedObservationsInput): Promise<UpdateBufferedObservationsResult> {
    await this.updateBufferedObservations(input);
    return { persisted: true, recordId: input.id };
  }

  /**
   * Swap buffered observations to active.
   * Atomic operation that:
   * 1. Appends bufferedObservations → activeObservations (based on activationRatio)
   * 2. Moves activated bufferedMessageIds → observedMessageIds
   * 3. Keeps remaining buffered content if activationRatio < 100
   * 4. Updates lastObservedAt
   *
   * Activates a prefix of the **stored** chunk list (`bufferedChunks` only overrides per-chunk
   * token weights), never moves the cursor backward, and returns `retired: true` without
   * writing when the target record was superseded.
   *
   * Returns info about what was activated for UI feedback.
   */
  async swapBufferedToActive(_input: SwapBufferedToActiveInput): Promise<SwapBufferedToActiveResult> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Create a new generation from a reflection.
   * Creates a new record with:
   * - originType: 'reflection'
   * - activeObservations containing the reflection
   * - generationCount incremented from the current record
   *
   * See {@link CreateReflectionGenerationInput} for how the stored record (not the snapshot)
   * decides the carried state, and how superseded or rewritten records are handled.
   */
  async createReflectionGeneration(_input: CreateReflectionGenerationInput): Promise<ObservationalMemoryRecord> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Update buffered reflection (async reflection in progress).
   * Called when reflection runs asynchronously via `bufferTokens`.
   */
  async updateBufferedReflection(_input: UpdateBufferedReflectionInput): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Swap buffered reflection to active observations.
   * Creates a new generation where activeObservations = bufferedReflection + unreflected observations.
   * The `tokenCount` in input is the processor-computed token count for the combined content.
   * Buffered observation chunks and buffering state move to the new generation, as in
   * `createReflectionGeneration`. If `currentRecord` was superseded, nothing is created and
   * the head is returned. If the stored buffered reflection or reflected line count differs from
   * `currentRecord`'s (another writer extended the buffer), nothing is created and the stored
   * record is returned.
   */
  async swapBufferedReflectionToActive(
    _input: SwapBufferedReflectionToActiveInput,
  ): Promise<ObservationalMemoryRecord> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Set the isReflecting flag.
   */
  async setReflectingFlag(_id: string, _isReflecting: boolean): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Set the isObserving flag.
   */
  async setObservingFlag(_id: string, _isObserving: boolean): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Set the isBufferingObservation flag and update lastBufferedAtTokens.
   * Called when async observation buffering starts (true) or ends/fails (false).
   * @param id - Record ID
   * @param isBuffering - Whether buffering is in progress
   * @param lastBufferedAtTokens - The pending token count at which this buffer was triggered (only set when isBuffering=true)
   *
   * A superseded `id` is redirected to the head generation.
   */
  async setBufferingObservationFlag(_id: string, _isBuffering: boolean, _lastBufferedAtTokens?: number): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Set the isBufferingReflection flag.
   * Called when async reflection buffering starts (true) or ends/fails (false).
   */
  async setBufferingReflectionFlag(_id: string, _isBuffering: boolean): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Insert a fully-formed observational memory record.
   * Used by thread cloning to copy OM state with remapped IDs.
   */
  async insertObservationalMemoryRecord(_record: ObservationalMemoryRecord): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Clear all observational memory for a thread/resource.
   * Removes all records and history.
   */
  async clearObservationalMemory(_threadId: string | null, _resourceId: string): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Set the pending message token count.
   * Called at the end of each OM processing step to persist the current
   * context window token count so the UI can display it on page load.
   * A superseded `id` is redirected to the head generation.
   */
  async setPendingMessageTokens(_id: string, _tokenCount: number): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Update the config of an existing observational memory record.
   * The provided config is deep-merged into the record's existing config.
   */
  async updateObservationalMemoryConfig(_input: UpdateObservationalMemoryConfigInput): Promise<void> {
    throw observationalMemoryNotSupportedError(this.constructor.name);
  }

  /**
   * Deep-merge two plain objects. Available for subclasses to merge
   * partial config overrides into existing record configs.
   */
  protected deepMergeConfig(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
    const output: Record<string, unknown> = { ...target };
    for (const key of Object.keys(source)) {
      const tVal = target[key];
      const sVal = source[key];
      if (isPlainObj(tVal) && isPlainObj(sVal)) {
        output[key] = this.deepMergeConfig(tVal, sVal);
      } else if (sVal !== undefined) {
        output[key] = sVal;
      }
    }
    return output;
  }

  /**
   * Validates metadata keys to prevent SQL injection attacks and prototype pollution.
   * Keys must start with a letter or underscore, followed by alphanumeric characters or underscores.
   * @param metadata - The metadata object to validate
   * @throws Error if any key contains invalid characters or is a disallowed key
   */
  protected validateMetadataKeys(metadata: Record<string, unknown> | undefined): void {
    if (!metadata) return;

    for (const key of Object.keys(metadata)) {
      // First check for disallowed prototype pollution keys
      if (DISALLOWED_METADATA_KEYS.has(key)) {
        throw new Error(`Invalid metadata key: "${key}".`);
      }

      // Then check pattern
      if (!SAFE_METADATA_KEY_PATTERN.test(key)) {
        throw new Error(
          `Invalid metadata key: "${key}". Keys must start with a letter or underscore and contain only alphanumeric characters and underscores.`,
        );
      }

      // Also limit key length to prevent potential issues
      if (key.length > MAX_METADATA_KEY_LENGTH) {
        throw new Error(`Metadata key "${key}" exceeds maximum length of ${MAX_METADATA_KEY_LENGTH} characters.`);
      }
    }
  }

  /**
   * Validates pagination parameters and returns safe offset.
   * @param page - Page number (0-indexed)
   * @param perPage - Items per page (0 is allowed and returns empty results)
   * @throws Error if page is negative, perPage is negative/invalid, or offset would overflow
   */
  protected validatePagination(page: number, perPage: number): void {
    if (!Number.isFinite(page) || !Number.isSafeInteger(page) || page < 0) {
      throw new Error('page must be >= 0');
    }

    // perPage: 0 is allowed (returns empty results), negative values are rejected
    if (!Number.isFinite(perPage) || !Number.isSafeInteger(perPage) || perPage < 0) {
      throw new Error('perPage must be >= 0');
    }

    // Skip overflow check when perPage is 0 (no offset needed)
    if (perPage === 0) {
      return;
    }

    // Prevent overflow when calculating offset
    const offset = page * perPage;
    if (!Number.isSafeInteger(offset) || offset > Number.MAX_SAFE_INTEGER) {
      throw new Error('page value too large');
    }
  }

  /**
   * Validates pagination input before normalization.
   * Use this when accepting raw perPageInput (number | false) from callers.
   *
   * When perPage is false (fetch all), page must be 0 since pagination is disabled.
   * When perPage is a number, delegates to validatePagination for full validation.
   *
   * @param page - Page number (0-indexed)
   * @param perPageInput - Items per page as number, or false to fetch all results
   * @throws Error if perPageInput is false and page !== 0
   * @throws Error if perPageInput is invalid (not false or a non-negative safe integer)
   * @throws Error if page is invalid or offset would overflow
   */
  protected validatePaginationInput(page: number, perPageInput: number | false): void {
    // Validate perPageInput type first
    if (perPageInput !== false) {
      if (typeof perPageInput !== 'number' || !Number.isFinite(perPageInput) || !Number.isSafeInteger(perPageInput)) {
        throw new Error('perPage must be false or a safe integer');
      }
      if (perPageInput < 0) {
        throw new Error('perPage must be >= 0');
      }
    }

    // When fetching all (perPage: false), only page 0 is valid
    if (perPageInput === false) {
      if (page !== 0) {
        throw new Error('page must be 0 when perPage is false');
      }
      // Still validate page is a valid integer
      if (!Number.isFinite(page) || !Number.isSafeInteger(page)) {
        throw new Error('page must be >= 0');
      }
      return;
    }

    // For numeric perPage, delegate to existing validation
    this.validatePagination(page, perPageInput);
  }
}

const THREAD_ORDER_BY_SET: Record<ThreadOrderBy, true> = {
  createdAt: true,
  updatedAt: true,
};

const THREAD_THREAD_SORT_DIRECTION_SET: Record<ThreadSortDirection, true> = {
  ASC: true,
  DESC: true,
};
