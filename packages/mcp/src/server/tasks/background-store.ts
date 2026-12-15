import type { BackgroundTask, BackgroundTaskManager, TaskContext, ToolExecutor } from '@mastra/core/background-tasks';
import type { IMastraLogger } from '@mastra/core/logger';
import type { BackgroundTasksStorage } from '@mastra/core/storage';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createTaskId, suggestedPollIntervalMs, taskKeyOf, TASKS_ERROR_CODES } from '../../shared/tasks';
import type { MCPDetailedTask, MCPTask, MCPTaskInputRequests, MCPTaskInputResponses } from '../../shared/tasks';
import {
  MCPTaskLimitError,
  decodeTaskListCursor,
  isPastTaskListCursor,
  matchesTaskListOptions,
  nextTaskListCursor,
  principalKeyOf,
  toListing,
} from './store';
import type {
  MCPTaskAccess,
  MCPTaskAdminOutcome,
  MCPTaskAttempt,
  MCPTaskAttemptTrace,
  MCPTaskCreateParams,
  MCPTaskListing,
  MCPTaskListOptions,
  MCPTaskListPage,
  MCPTaskLimits,
  MCPTaskRunOptions,
  MCPTaskStore,
  MCPTaskStoreAdmin,
  MCPTaskTrace,
  MCPTaskWork,
} from './store';

export { principalKeyOf, taskKeyOf } from './store';

/** What the store needs from a task's `context`: which tool it runs. */
export interface BackgroundToolTaskContext extends Record<string, unknown> {
  toolName: string;
}

export interface BackgroundTaskMCPTaskStoreOptions {
  manager: BackgroundTaskManager;
  /** The MCP server's id; scopes rows, owners and static executors to this server. */
  serverId: string;
  /** Rebuilds a task's work from nothing but its persisted context. */
  workFor: (context: BackgroundToolTaskContext) => MCPTaskWork;
  /** Whether a crashed attempt of this tool runs again. */
  recoverFor: (toolName: string) => boolean;
  /**
   * Called with a task's context when it is cancelled or expires before finishing, on whichever
   * instance does so, even while no attempt runs (e.g. while it waits for input). Stops whatever
   * the task stands for outside the store, such as a suspended workflow run. Not awaited: the
   * cancel answers and the sweep goes on without waiting for it; errors are logged.
   */
  onCancel?: (context: BackgroundToolTaskContext) => void | Promise<void>;
  /** Read on every log, since Mastra sets the server's logger after registering it. */
  logger?: () => IMastraLogger;
}

/** The MCP side of a task, kept in the row's `metadata`. */
export interface BackgroundTaskEnvelope {
  v: 1;
  /** The caller's principal, hashed with {@link principalKeyOf}. */
  principalKey: string;
  /** The span of the request that created the task; every attempt's span is its child. */
  trace?: MCPTaskTrace;
  /** Who sent the task, readable for operators; never a credential, and never used to authorize. */
  clientLabel?: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  recover: boolean;
  /** The open suspension's requests, and the answers given to them so far. */
  inputRequests?: MCPTaskInputRequests;
  inputResponses?: MCPTaskInputResponses;
  /** Every input key this task ever asked for; keys must be unique over its lifetime. */
  usedInputKeys: string[];
  /** Attempts started so far, resumes included, for a traced task's attempt spans. */
  attempts?: number;
}

/** What the executor receives as `args`: it gets nothing else from the row. */
interface RowArgs {
  taskKey: string;
  context: BackgroundToolTaskContext;
}

/** What `tasks/update` hands the resumed attempt through `resumeData`. */
interface RowResume {
  inputResponses: MCPTaskInputResponses;
  suspendPayload: unknown;
}

const ENVELOPE_VERSION = 1;
/** For `ttlMs: null`: a deadline cleanup never reaches. */
const NEVER = new Date('9999-12-31T00:00:00.000Z');
/** The longest delay `setTimeout` honours; larger values fire at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
/** How long an expired task still answers `failed` before it is forgotten. */
const EXPIRED_RETENTION_MS = 60_000;
/** What core writes when recovery reclaims a crashed attempt it won't run again. */
const CORE_LOST_MESSAGE = 'Worker process terminated before task completed';
export const TASK_LOST_MESSAGE = 'task lost: the server restarted while it was running';
export const TASK_EXPIRED_MESSAGE = 'Task expired before it finished';
const TERMINAL_ROW_STATUSES = new Set<BackgroundTask['status']>(['completed', 'failed', 'cancelled', 'timed_out']);
const OPEN_ROW_STATUSES: BackgroundTask['status'][] = ['pending', 'running', 'suspended'];
const UPDATE_ATTEMPTS = 3;
/**
 * The row statuses {@link projectTask} can turn into each task status: a suspended row whose
 * requests are all answered is working, and an open row past its TTL is failed.
 */
const ROW_STATUSES_FOR: Record<MCPTask['status'], BackgroundTask['status'][]> = {
  working: ['pending', 'running', 'suspended'],
  input_required: ['suspended'],
  completed: ['completed'],
  cancelled: ['cancelled'],
  failed: ['failed', 'timed_out', ...OPEN_ROW_STATUSES],
};
/** How long an aborted attempt's row is watched for core to record why: from 50ms apart, backing off to 1s. */
const ABORT_SETTLE_FIRST_READ_MS = 50;
const ABORT_SETTLE_MAX_READ_MS = 1_000;
/** The most rows one sweep reads, in each of its two listings. */
const SWEEP_BATCH = 100;

/** Running, or pending but pinned (`pinToWorker`) to the worker that holds its attempt. */
function isOwned(row: BackgroundTask): boolean {
  return row.status === 'running' || (row.status === 'pending' && Boolean(row.ownerId));
}

function isTerminalRow(row: BackgroundTask): boolean {
  return TERMINAL_ROW_STATUSES.has(row.status);
}

function envelopeOf(row: BackgroundTask): BackgroundTaskEnvelope | undefined {
  const metadata = row.metadata as Partial<BackgroundTaskEnvelope> | undefined;
  return metadata?.v === ENVELOPE_VERSION && typeof metadata.principalKey === 'string'
    ? (metadata as BackgroundTaskEnvelope)
    : undefined;
}

function openInputRequests(envelope: BackgroundTaskEnvelope): MCPTaskInputRequests {
  const answered = envelope.inputResponses ?? {};
  return Object.fromEntries(Object.entries(envelope.inputRequests ?? {}).filter(([key]) => !(key in answered)));
}

function isFullyAnswered(row: BackgroundTask, envelope: BackgroundTaskEnvelope): boolean {
  return (
    row.status === 'suspended' &&
    Object.keys(envelope.inputRequests ?? {}).length > 0 &&
    Object.keys(openInputRequests(envelope)).length === 0
  );
}

/**
 * Stopped by a client, by expiry (the sweep cancels the row, then records it as failed), or by core
 * timing the attempt out at the task's TTL.
 */
function wasStopped(row: BackgroundTask, now: number): boolean {
  return row.status === 'cancelled' || row.status === 'timed_out' || (row.status === 'failed' && isExpired(row, now));
}

function isExpired(row: BackgroundTask, now: number): boolean {
  return row.expiresAt !== undefined && row.expiresAt.getTime() <= now;
}

/** Terminal past its deadline: gone, whether or not cleanup has deleted the row yet. */
function isForgotten(row: BackgroundTask, now: number): boolean {
  return isTerminalRow(row) && row.expiresAt !== undefined && row.expiresAt.getTime() + EXPIRED_RETENTION_MS <= now;
}

function latest(...dates: Array<Date | undefined>): Date {
  return new Date(Math.max(...dates.filter((date): date is Date => date !== undefined).map(date => date.getTime())));
}

/**
 * Projects a background-task row onto the MCP task it backs, as `tasks/get` answers it.
 *
 * A row still running past its TTL reads as `failed` before the sweep gets to it.
 */
export function projectTask(
  row: BackgroundTask,
  envelope: BackgroundTaskEnvelope,
  taskId: string,
  now: number,
): MCPDetailedTask {
  const base: MCPTask = {
    taskId,
    status: 'working',
    createdAt: row.createdAt.toISOString(),
    lastUpdatedAt: latest(row.createdAt, row.startedAt, row.suspendedAt, row.completedAt).toISOString(),
    ttlMs: envelope.ttlMs,
    pollIntervalMs: envelope.pollIntervalMs ?? suggestedPollIntervalMs(row.createdAt.getTime(), now),
  };
  const failed = (message: string): MCPDetailedTask => ({
    ...base,
    status: 'failed',
    error: { code: TASKS_ERROR_CODES.InternalError, message },
  });
  if (!isTerminalRow(row) && isExpired(row, now)) return failed(TASK_EXPIRED_MESSAGE);
  switch (row.status) {
    case 'pending':
    case 'running':
      return base as MCPDetailedTask;
    case 'suspended': {
      const open = openInputRequests(envelope);
      // Every key answered: the resume is on its way, so the task is working again.
      return Object.keys(open).length === 0
        ? (base as MCPDetailedTask)
        : { ...base, status: 'input_required', inputRequests: open };
    }
    case 'completed':
      return { ...base, status: 'completed', result: { ...(row.result as CallToolResult) } };
    case 'cancelled':
      return { ...base, status: 'cancelled' };
    case 'timed_out':
      return failed(isExpired(row, now) ? TASK_EXPIRED_MESSAGE : (row.error?.message ?? 'Task timed out'));
    case 'failed': {
      const message = row.error?.message ?? 'Task failed';
      return failed(message === CORE_LOST_MESSAGE ? TASK_LOST_MESSAGE : message);
    }
  }
}

interface Gate {
  promise: Promise<{ work: MCPTaskWork; options: MCPTaskRunOptions }>;
  resolve: (value: { work: MCPTaskWork; options: MCPTaskRunOptions }) => void;
  rowId?: string;
}

/**
 * An {@link MCPTaskStore} on Mastra's background tasks: every MCP task is a background-task row in
 * Mastra's storage, so any instance sharing that storage can read, answer and cancel it, and run it.
 *
 * Rows are owned by `mcp-server:<serverId>` and keyed by a hash of the task id. Each attempt runs
 * the tool's work rebuilt from the row (`workFor`), through a static executor registered for
 * every task tool, so a worker other than the creating one can run it.
 */
export class BackgroundTaskMCPTaskStore implements MCPTaskStore, MCPTaskStoreAdmin {
  readonly #manager: BackgroundTaskManager;
  readonly #owner: string;
  readonly #workFor: BackgroundTaskMCPTaskStoreOptions['workFor'];
  readonly #recoverFor: BackgroundTaskMCPTaskStoreOptions['recoverFor'];
  readonly #getLogger?: () => IMastraLogger;
  readonly #gates = new Map<string, Gate>();
  /**
   * Aborts for first attempts already running under their request, by row id, until the row's
   * executor takes the attempt over. A row pinned here can wait for a slot while its attempt runs,
   * and the manager can't abort an attempt it never started.
   */
  readonly #firstAttempts = new Map<string, (reason: unknown) => void>();
  readonly #executors = new Set<string>();
  readonly #onCancel: BackgroundTaskMCPTaskStoreOptions['onCancel'];
  #sweepTimer?: ReturnType<typeof setInterval>;
  #closed = false;
  #sweeping?: Promise<void>;
  /** The page of open rows the next sweep checks. */
  #sweepPage = 0;

  constructor(options: BackgroundTaskMCPTaskStoreOptions) {
    this.#manager = options.manager;
    this.#owner = `mcp-server:${options.serverId}`;
    this.#workFor = options.workFor;
    this.#recoverFor = options.recoverFor;
    this.#onCancel = options.onCancel;
    this.#getLogger = options.logger;
  }

  /** The `agentId` every row of this server carries. */
  get owner(): string {
    return this.#owner;
  }

  /**
   * The row's `toolName`: `mcp-server:<serverId>:<tool>`. Core looks an executor up as
   * `<agentId>:<toolName>`, then as the bare `toolName`; the bare lookup hits the executor
   * registered under this name, never a Mastra tool named like the MCP tool. Where no executor is
   * registered (the server closed, an older instance, a worker without the server), the attempt
   * fails instead of running a same-named tool with the task's arguments.
   */
  #rowToolName(toolName: string): string {
    return `${this.#owner}:${toolName}`;
  }

  /**
   * Registers the executor that runs `toolName`'s tasks on any worker. It must be registered on
   * every instance before the manager recovers rows, or recovered attempts find no executor.
   */
  registerTool(toolName: string): void {
    const key = this.#rowToolName(toolName);
    this.#manager.registerStaticExecutor(key, {
      execute: (args, options) => {
        const { context } = args as unknown as RowArgs;
        return this.#execute(this.#workFor(context), args as unknown as RowArgs, options);
      },
    });
    this.#executors.add(key);
  }

  async create(
    params: MCPTaskCreateParams,
    { pinToWorker = false, clientLabel }: { pinToWorker?: boolean; clientLabel?: string } = {},
  ): Promise<MCPTask> {
    const context = params.context as BackgroundToolTaskContext | undefined;
    if (!context || typeof context.toolName !== 'string') {
      throw new Error('A background-task MCP task needs the tool it runs in its context');
    }
    // Tools added after registration get their executor on first use.
    if (!this.#executors.has(this.#rowToolName(context.toolName))) this.registerTool(context.toolName);
    this.#startSweeping();
    const taskId = createTaskId();
    const taskKey = taskKeyOf(taskId);
    const recover = this.#recoverFor(context.toolName);
    const principalKey = principalKeyOf(params.principal);
    if (params.limits) await this.#checkLimits(params.limits, principalKey);
    const envelope: BackgroundTaskEnvelope = {
      v: ENVELOPE_VERSION,
      principalKey,
      ...(clientLabel !== undefined && { clientLabel }),
      ...(params.trace && { trace: { traceId: params.trace.traceId, spanId: params.trace.spanId } }),
      ttlMs: params.ttlMs,
      ...(params.pollIntervalMs !== undefined && { pollIntervalMs: params.pollIntervalMs }),
      recover,
      usedInputKeys: [],
    };
    const createdAt = Date.now();
    const gate = {} as Gate;
    gate.promise = new Promise(resolve => (gate.resolve = resolve));
    this.#gates.set(taskId, gate);

    // Process-affine: the first attempt may be the one already running under this request, so
    // it must not be dispatched elsewhere. Later attempts go through `work` here as well.
    let first = true;
    const executor: ToolExecutor = {
      execute: async (args, options) => {
        const { work, options: runOptions } = await gate.promise;
        const initial = first ? runOptions.initialAttempt : undefined;
        first = false;
        // From here the attempt is aborted through the executor's signal.
        if (initial && gate.rowId) this.#firstAttempts.delete(gate.rowId);
        return this.#execute(work, args as unknown as RowArgs, options, initial);
      },
    };
    const taskContext: TaskContext = { executor };
    const args: RowArgs = { taskKey, context };
    try {
      const { task, fallbackToSync } = await this.#manager.enqueue(
        {
          runId: taskKey,
          toolName: this.#rowToolName(context.toolName),
          toolCallId: taskKey,
          args: args as unknown as Record<string, unknown>,
          agentId: this.#owner,
          resourceId: `${this.#owner}:${principalKey}`,
          timeoutMs: params.ttlMs === null ? MAX_TIMEOUT_MS : Math.min(Math.max(params.ttlMs, 1), MAX_TIMEOUT_MS),
          // Tool errors complete the task with `isError`, so only a lost attempt is ever run again.
          maxRetries: 0,
          maxDeliveryAttempts: recover ? 2 : 1,
          expiresAt: params.ttlMs === null ? NEVER : new Date(createdAt + params.ttlMs),
          metadata: envelope as unknown as Record<string, unknown>,
        },
        taskContext,
        // An attempt already running under the request must not also run on a peer that finds
        // the row pending. While the pin's lease is live, peers skip it; if this process dies,
        // the lost attempt runs again only when `recover` allows a second delivery.
        { pinToWorker },
      );
      if (fallbackToSync) {
        throw new Error("Background tasks are at capacity and backpressure is 'fallback-sync'; MCP tasks need 'queue'");
      }
      gate.rowId = task.id;
    } catch (error) {
      this.#gates.delete(taskId);
      throw error;
    }
    return {
      taskId,
      status: 'working',
      createdAt: new Date(createdAt).toISOString(),
      lastUpdatedAt: new Date(createdAt).toISOString(),
      ttlMs: params.ttlMs,
      pollIntervalMs: params.pollIntervalMs ?? suggestedPollIntervalMs(createdAt, createdAt),
    };
  }

  /**
   * Counts open rows (not finished and not past their TTL) in storage, so the limits hold across
   * every instance sharing it. Counting and inserting are separate writes, so creates racing on
   * different instances can each pass the count and overshoot a limit by up to their number.
   */
  async #checkLimits(limits: MCPTaskLimits, principalKey: string): Promise<void> {
    const open = {
      agentId: this.#owner,
      status: OPEN_ROW_STATUSES,
      dateFilterBy: 'expiresAt' as const,
      // Rows past their TTL are already reported failed, sweep or not.
      fromDate: new Date(Date.now() + 1),
      perPage: 1,
    };
    const mine = await this.#manager.listTasks({ ...open, resourceId: `${this.#owner}:${principalKey}` });
    if (mine.total >= limits.perPrincipal) throw new MCPTaskLimitError('principal', limits.perPrincipal);
    const all = await this.#manager.listTasks(open);
    if (all.total >= limits.total) throw new MCPTaskLimitError('total', limits.total);
  }

  run(taskId: string, work: MCPTaskWork, options: MCPTaskRunOptions = {}): void {
    const gate = this.#gates.get(taskId);
    if (!gate) throw new Error(`MCP task ${taskKeyOf(taskId)} not found`);
    this.#gates.delete(taskId);
    const { initialAttempt } = options;
    if (initialAttempt && gate.rowId) {
      const rowId = gate.rowId;
      this.#firstAttempts.set(rowId, initialAttempt.abort);
      const done = () => {
        if (this.#firstAttempts.get(rowId) === initialAttempt.abort) this.#firstAttempts.delete(rowId);
      };
      initialAttempt.outcome.then(done, done);
    }
    gate.resolve({ work, options });
  }

  async get(taskId: string, access: MCPTaskAccess): Promise<MCPDetailedTask | undefined> {
    this.#startSweeping();
    const found = await this.#find(taskKeyOf(taskId), access);
    if (!found) return undefined;
    const { row, envelope } = found;
    // A task finished on another instance leaves its context registered here.
    if (isTerminalRow(row)) this.#manager.deregisterTaskContext(row.id);
    // The resume queued for a fully answered task is process-local; issue it again in case it was lost.
    if (isFullyAnswered(row, envelope)) await this.#resume(row, envelope);
    return projectTask(row, envelope, taskId, Date.now());
  }

  async update(taskId: string, inputResponses: MCPTaskInputResponses, access: MCPTaskAccess): Promise<boolean> {
    const taskKey = taskKeyOf(taskId);
    return (await this.#update(taskKey, inputResponses, `with key "${taskKey}"`, access)) !== 'not_found';
  }

  async cancel(taskId: string, access: MCPTaskAccess): Promise<boolean> {
    return (await this.#cancel(taskKeyOf(taskId), access)) !== 'not_found';
  }

  /** Lists this server's tasks across principals, most recently created first. */
  async list(options: MCPTaskListOptions = {}): Promise<MCPTaskListPage> {
    this.#startSweeping();
    const limit = options.limit ?? 50;
    const cursor = decodeTaskListCursor(options.cursor);
    const now = Date.now();
    const matching: MCPTaskListing[] = [];
    // Surface, client and key are row columns, so storage filters them. A row's status isn't the
    // task's (an expired running row is a failed task), so storage only narrows to the row statuses
    // that can become it, and the status is checked here. A status filter then reads its own rows,
    // plus open rows for `failed`, which `maxOpenTasks` bounds. Skipped rows can leave a page short,
    // so keep reading until one task more than `limit` is found or rows run out.
    for (let page = 0; matching.length <= limit; page++) {
      const { tasks } = await this.#manager.listTasks({
        agentId: this.#owner,
        ...(options.surface && { toolName: this.#rowToolName(options.surface) }),
        ...(options.principalKey && { resourceId: `${this.#owner}:${options.principalKey}` }),
        ...(options.taskKey && { toolCallId: options.taskKey }),
        ...(options.status && { status: ROW_STATUSES_FOR[options.status] }),
        // `toDate` is exclusive; tasks created in the cursor's millisecond are sorted out below.
        ...(cursor && { toDate: new Date(Date.parse(cursor.before) + 1) }),
        orderBy: 'createdAt',
        orderDirection: 'desc',
        page,
        perPage: limit + 1,
      });
      for (const row of tasks) {
        const envelope = envelopeOf(row);
        if (!envelope || isForgotten(row, now)) continue;
        const { context } = row.args as unknown as RowArgs;
        const listing = toListing(
          row.toolCallId,
          envelope.principalKey,
          context,
          projectTask(row, envelope, '', now),
          envelope.clientLabel,
        );
        if (!isPastTaskListCursor(listing, cursor) || !matchesTaskListOptions(listing, options)) continue;
        matching.push(listing);
        if (matching.length > limit) break;
      }
      if (tasks.length <= limit) break;
    }
    const listings = matching.slice(0, limit);
    return {
      listings,
      ...(matching.length > limit && { nextCursor: nextTaskListCursor(listings, cursor) }),
    };
  }

  updateByKey(taskKey: string, inputResponses: MCPTaskInputResponses): Promise<MCPTaskAdminOutcome> {
    return this.#update(taskKey, inputResponses, `with key "${taskKey}"`);
  }

  cancelByKey(taskKey: string): Promise<MCPTaskAdminOutcome> {
    return this.#cancel(taskKey);
  }

  /** Without `access`, any principal's task (admin). `label` names the task in errors. */
  async #update(
    taskKey: string,
    inputResponses: MCPTaskInputResponses,
    label: string,
    access?: MCPTaskAccess,
  ): Promise<MCPTaskAdminOutcome> {
    this.#startSweeping();
    const found = await this.#find(taskKey, access);
    if (!found) return 'not_found';
    let { row, envelope } = found;
    let stored = false;
    const storage = await this.#manager.getStorage();
    // The answers are persisted before acknowledging: the resume they trigger may be lost with
    // this process, and whichever instance sees the answered row next resumes it.
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS && row.status === 'suspended'; attempt++) {
      const open = openInputRequests(envelope);
      const accepted = Object.entries(inputResponses).filter(([key]) => key in open);
      if (accepted.length === 0) break;
      const next: BackgroundTaskEnvelope = {
        ...envelope,
        inputResponses: { ...envelope.inputResponses, ...Object.fromEntries(accepted) },
      };
      const written = await storage.updateTask(
        row.id,
        { metadata: next as unknown as Record<string, unknown> },
        // Fenced on the suspension these answers are for: once the tool resumes and asks again,
        // the row is suspended anew, and this write must not land on the new questions.
        { expectedStatus: 'suspended', expectedSuspendedAt: row.suspendedAt ?? null },
      );
      const reread = await storage.getTask(row.id);
      const rereadEnvelope = reread && envelopeOf(reread);
      if (!reread || !rereadEnvelope) return 'not_found';
      row = reread;
      envelope = rereadEnvelope;
      // A concurrent update can overwrite these answers; check they landed, and write again if not.
      if (written && accepted.every(([key]) => key in (envelope.inputResponses ?? {}))) {
        stored = true;
        break;
      }
    }
    // Still waiting for answers this request gave, but they weren't stored: don't acknowledge them.
    // (Answers for keys no longer open, or for a task no longer waiting, are ignored.)
    if (!stored && row.status === 'suspended') {
      const open = openInputRequests(envelope);
      if (Object.keys(inputResponses).some(key => key in open && !(key in (envelope.inputResponses ?? {})))) {
        throw new Error(`Could not store the input responses for MCP task ${label}`);
      }
    }
    if (isFullyAnswered(row, envelope)) await this.#resume(row, envelope);
    return stored ? 'done' : 'ignored';
  }

  async traceOf(taskId: string, access: MCPTaskAccess): Promise<MCPTaskTrace | undefined> {
    return (await this.#find(taskKeyOf(taskId), access))?.envelope.trace;
  }

  async #cancel(taskKey: string, access?: MCPTaskAccess): Promise<MCPTaskAdminOutcome> {
    this.#startSweeping();
    const found = await this.#find(taskKey, access);
    if (!found) return 'not_found';
    if (isTerminalRow(found.row)) return 'ignored';
    try {
      await this.#manager.cancel(found.row.id);
    } catch (error) {
      this.#getLogger?.().warn('Could not cancel MCP task', { error });
    }
    this.#abortFirstAttempt(found.row.id, new Error('Task cancelled'));
    this.#notifyCancel(found.row);
    return 'done';
  }

  /** Fire and forget: a slow hook must hold up neither the `tasks/cancel` ack nor the sweep. */
  #notifyCancel(row: BackgroundTask): void {
    const onCancel = this.#onCancel;
    if (!onCancel) return;
    const context = (row.args as unknown as RowArgs).context;
    void Promise.resolve()
      .then(() => onCancel(context))
      .catch(error => this.#getLogger?.().warn('Could not stop what a cancelled MCP task stands for', { error }));
  }

  /**
   * An attempt here was aborted. The abort says why only in core's message, so read the row: if
   * another instance cancelled or expired the task, or core timed the attempt out, run `onCancel`
   * here as well, where the work may be executing (a workflow run, say). Core records a timeout only
   * once the aborted attempt settles, so a row still running under this worker is read again, less
   * often each time and again after a failed read, until core records how the attempt ended. A shutdown releases the lease and a
   * lost lease changes the owner: either leaves the row running without this worker, and the work
   * alone.
   */
  #notifyIfCancelled(taskKey: string): void {
    const check = async () => {
      for (let wait = ABORT_SETTLE_FIRST_READ_MS; !this.#closed; wait = Math.min(wait * 2, ABORT_SETTLE_MAX_READ_MS)) {
        let row: BackgroundTask | undefined;
        try {
          row = (await this.#manager.listTasks({ agentId: this.#owner, toolCallId: taskKey, perPage: 1 })).tasks[0];
        } catch (error) {
          this.#getLogger?.().warn('Could not read an aborted MCP task attempt; reading it again', { error });
          await new Promise(resolve => setTimeout(resolve, wait));
          continue;
        }
        if (!row) return;
        if (wasStopped(row, Date.now())) return this.#notifyCancel(row);
        if (row.status !== 'running' || row.ownerId !== this.#manager.ownerId) return;
        await new Promise(resolve => setTimeout(resolve, wait));
      }
    };
    check().catch(error => this.#getLogger?.().warn('Could not check why an MCP task attempt was aborted', { error }));
  }

  #abortFirstAttempt(rowId: string, reason: Error): void {
    const abort = this.#firstAttempts.get(rowId);
    if (!abort) return;
    this.#firstAttempts.delete(rowId);
    abort(reason);
  }

  /**
   * Stops sweeping, waits for a sweep already running to stop at its next step, then unregisters
   * this store's executors. Rows stay in storage.
   */
  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
    await this.#sweeping?.catch(() => {});
    for (const key of this.#executors) this.#manager.unregisterStaticExecutor(key);
    this.#executors.clear();
  }

  /**
   * Repairs what no request would: expires rows past their TTL, resumes answered rows whose
   * process-local resume was lost, and settles rows whose worker died while this manager was
   * already running (the manager itself only recovers rows when it starts).
   */
  sweep(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#sweeping ??= this.#sweep().finally(() => (this.#sweeping = undefined));
    return this.#sweeping;
  }

  /**
   * Starts the periodic sweep before any task request, so this instance settles rows a dead worker
   * left behind even if no client ever asks it about a task. Does nothing once the store is closed.
   */
  startSweeping(): void {
    this.#startSweeping();
  }

  #startSweeping(): void {
    if (this.#sweepTimer || this.#closed) return;
    // Once per lease: a dead worker's rows are noticed about a lease after it stops renewing.
    this.#sweepTimer = setInterval(() => {
      this.sweep().catch(error => this.#getLogger?.().debug('MCP task sweep failed', { error }));
    }, this.#manager.config.leaseDurationMs);
    this.#sweepTimer.unref?.();
  }

  /**
   * Bounded per tick, however many rows are open: it expires at most {@link SWEEP_BATCH} rows past
   * their TTL, and checks one page of {@link SWEEP_BATCH} other open rows, moving to the next page
   * on the next tick. Rows that need a restart are restarted only while slots are free.
   */
  async #sweep(): Promise<void> {
    // Each step checks `#closed`: a store closed mid-sweep touches no more rows.
    const storage = await this.#manager.getStorage();
    const now = Date.now();
    const lease = this.#manager.config.leaseDurationMs;
    // A first attempt running here whose row another instance cancelled or expired.
    for (const rowId of this.#firstAttempts.keys()) {
      if (this.#closed) return;
      const current = await storage.getTask(rowId).catch(() => undefined);
      if (current && isTerminalRow(current) && !this.#closed)
        this.#abortFirstAttempt(rowId, new Error('Task cancelled'));
    }

    // Finished rows past their TTL and retention. The manager only deletes rows when
    // `backgroundTasks.cleanup` is set; `ttlMs: null` rows carry the `NEVER` deadline and stay.
    if (this.#closed) return;
    if (storage.supportsTaskExpiry) {
      await storage
        .deleteTasks({
          agentId: this.#owner,
          status: [...TERMINAL_ROW_STATUSES],
          dateFilterBy: 'expiresAt',
          toDate: new Date(now - EXPIRED_RETENTION_MS),
        })
        .catch(error => this.#getLogger?.().debug('Could not delete expired MCP tasks', { error }));
    }

    if (this.#closed) return;
    const { tasks: expired } = await this.#manager.listTasks({
      agentId: this.#owner,
      status: OPEN_ROW_STATUSES,
      dateFilterBy: 'expiresAt',
      toDate: new Date(now + 1),
      perPage: SWEEP_BATCH,
    });
    for (const row of expired) {
      if (this.#closed) return;
      if (!envelopeOf(row)) continue;
      await this.#expire(storage, row).catch(error =>
        this.#getLogger?.().debug('Could not expire MCP task', { error }),
      );
    }

    if (this.#closed) return;
    const { tasks: rows } = await this.#manager.listTasks({
      agentId: this.#owner,
      status: OPEN_ROW_STATUSES,
      orderBy: 'createdAt',
      orderDirection: 'asc',
      page: this.#sweepPage,
      perPage: SWEEP_BATCH,
    });
    this.#sweepPage = rows.length < SWEEP_BATCH ? 0 : this.#sweepPage + 1;
    const restarts: string[] = [];
    for (const row of rows) {
      if (this.#closed) return;
      const envelope = envelopeOf(row);
      if (!envelope || isExpired(row, now)) continue;
      try {
        if (isFullyAnswered(row, envelope)) await this.#resume(row, envelope);
        // No lease at all: a worker that shut down gracefully handed it back, leaving the row running.
        else if (isOwned(row) && (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() <= now)) {
          if ((await this.#reclaim(storage, row, envelope)) && !this.#closed) restarts.push(row.id);
        } else if (row.status === 'pending' && !row.ownerId && now - row.createdAt.getTime() >= lease) {
          // Never started, or reclaimed for another attempt, and still waiting a lease on: it may
          // be queued in a process that died, and the manager only dispatches such rows when it
          // starts. Nothing of it ran, and the dispatch claim is fenced, so this is safe either way.
          restarts.push(row.id);
        }
      } catch (error) {
        this.#getLogger?.().debug('Could not sweep MCP task', { error });
      }
    }
    if (restarts.length === 0 || this.#closed) return;
    // Rows without a slot stay pending for a later sweep, instead of each costing a failed restart.
    const free = await this.#freeSlots(storage);
    for (const rowId of restarts.slice(0, free)) {
      if (this.#closed) return;
      await this.#restart(rowId);
    }
  }

  /** Slots this server's rows can take now, by the manager's global and per-owner limits. */
  async #freeSlots(storage: BackgroundTasksStorage): Promise<number> {
    const { globalConcurrency, perAgentConcurrency, perOwnerConcurrency } = this.#manager.config;
    const ownerLimit =
      perOwnerConcurrency && Object.hasOwn(perOwnerConcurrency, this.#owner)
        ? perOwnerConcurrency[this.#owner]!
        : perAgentConcurrency;
    const [running, mine] = await Promise.all([storage.getRunningCount(), storage.getRunningCountByAgent(this.#owner)]);
    return Math.max(0, Math.min(globalConcurrency - running, ownerLimit - mine));
  }

  /** Aborts the work, then records the task as failed until its retention ends. */
  async #expire(storage: BackgroundTasksStorage, row: BackgroundTask): Promise<void> {
    await this.#manager.cancel(row.id);
    this.#abortFirstAttempt(row.id, new Error(TASK_EXPIRED_MESSAGE));
    this.#notifyCancel(row);
    await storage.updateTask(
      row.id,
      {
        status: 'failed',
        error: { message: TASK_EXPIRED_MESSAGE },
        completedAt: new Date(),
        // Kept as long as a finished task would be, so `tasks/get` can still report the failure.
        expiresAt: new Date(Date.now() + EXPIRED_RETENTION_MS),
      },
      { expectedStatus: 'cancelled' },
    );
  }

  /**
   * A running row, or a pending row pinned to the worker running its first attempt, whose lease
   * lapsed or was released: its worker died, or shut down, with the attempt in flight. Fenced like
   * the manager's own recovery, so of all instances (and managers) noticing it, exactly one
   * settles it. Returns whether it won the row back to pending, for the sweep to restart.
   */
  async #reclaim(
    storage: BackgroundTasksStorage,
    row: BackgroundTask,
    envelope: BackgroundTaskEnvelope,
  ): Promise<boolean> {
    const fence = {
      expectedStatus: row.status,
      expectedOwnerId: row.ownerId ?? null,
      expectedLeaseExpiresAt: row.leaseExpiresAt ?? null,
    };
    // A row a graceful shutdown handed back has no owner: nothing was lost, so restarting it spends nothing,
    // as in core's recovery. Rows written before deliveries were counted spend `retryCount` on a lost attempt.
    const lostDelivery = !row.ownerId
      ? {}
      : row.maxDeliveryAttempts === undefined
        ? row.retryCount < row.maxRetries && { retryCount: row.retryCount + 1 }
        : (row.deliveryAttempts ?? 1) < row.maxDeliveryAttempts && {
            deliveryAttempts: (row.deliveryAttempts ?? 1) + 1,
          };
    if (envelope.recover && lostDelivery) {
      const won = await storage.updateTask(
        row.id,
        { status: 'pending', ...lostDelivery, ownerId: undefined, leaseExpiresAt: undefined },
        fence,
      );
      return won;
    }
    await storage.updateTask(
      row.id,
      {
        status: 'failed',
        error: { message: TASK_LOST_MESSAGE },
        completedAt: new Date(),
        ownerId: undefined,
        leaseExpiresAt: undefined,
      },
      fence,
    );
    return false;
  }

  /** Dispatches a reclaimed row; the dispatch claim is fenced, so it runs once however often this is called. */
  async #restart(rowId: string): Promise<void> {
    try {
      await this.#manager.restart(rowId);
    } catch (error) {
      // No slot yet, or another worker already took it: the next sweep tries again.
      this.#getLogger?.().debug('Could not restart MCP task', { error });
    }
  }

  /** Without `access`, any principal's task (admin). */
  async #find(
    taskKey: string,
    access?: MCPTaskAccess,
  ): Promise<{ row: BackgroundTask; envelope: BackgroundTaskEnvelope } | undefined> {
    const principalKey = access && principalKeyOf(access.principal);
    const { tasks } = await this.#manager.listTasks({
      agentId: this.#owner,
      ...(principalKey !== undefined && { resourceId: `${this.#owner}:${principalKey}` }),
      toolCallId: taskKey,
      perPage: 1,
    });
    const row = tasks[0];
    const envelope = row && envelopeOf(row);
    if (!row || !envelope || (principalKey !== undefined && envelope.principalKey !== principalKey)) return undefined;
    if (isForgotten(row, Date.now())) return undefined;
    return { row, envelope };
  }

  async #resume(row: BackgroundTask, envelope: BackgroundTaskEnvelope): Promise<void> {
    const resumeData: RowResume = { inputResponses: envelope.inputResponses ?? {}, suspendPayload: row.suspendPayload };
    try {
      await this.#manager.resume(row.id, resumeData, { onNoSlot: 'queue' });
    } catch (error) {
      // Resumed or cancelled meanwhile, or the manager is down: the next read or sweep tries again.
      this.#getLogger?.().debug('Could not resume MCP task', { error });
    }
  }

  /**
   * Counts the attempt this worker just claimed, for a traced task, and describes it for its span.
   * The write is fenced on the claim; losing it only costs the span its number.
   */
  async #countAttempt(taskKey: string, resumed: boolean): Promise<MCPTaskAttemptTrace | undefined> {
    const { tasks } = await this.#manager.listTasks({ agentId: this.#owner, toolCallId: taskKey, perPage: 1 });
    const row = tasks[0];
    const envelope = row && envelopeOf(row);
    if (!row || !envelope?.trace) return undefined;
    const attempt = (envelope.attempts ?? 0) + 1;
    const storage = await this.#manager.getStorage();
    await storage
      .updateTask(
        row.id,
        { metadata: { ...envelope, attempts: attempt } },
        { expectedStatus: 'running', expectedOwnerId: row.ownerId ?? null },
      )
      .catch(() => undefined);
    // A run that is neither the first nor a resume replaces an attempt lost with its worker.
    return { ...envelope.trace, taskKey, attempt, resumed, recovered: !resumed && attempt > 1 };
  }

  /** Runs one attempt and turns its outcome into what the background-task workflow records. */
  async #execute(
    work: MCPTaskWork,
    args: RowArgs,
    options: Parameters<ToolExecutor['execute']>[1],
    initial?: MCPTaskRunOptions['initialAttempt'],
  ): Promise<unknown> {
    const signal = options?.abortSignal ?? new AbortController().signal;
    const resumeData = options?.resumeData as RowResume | undefined;
    const trace = await this.#countAttempt(args.taskKey, resumeData !== undefined);
    let outcome: Promise<Awaited<ReturnType<MCPTaskWork>>>;
    if (initial) {
      const abort = () => initial.abort(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      outcome = initial.outcome.finally(() => signal.removeEventListener('abort', abort));
    } else {
      const attempt: MCPTaskAttempt = {
        signal,
        ...(trace && { trace }),
        ...(resumeData && {
          resume: { inputResponses: resumeData.inputResponses, suspendPayload: resumeData.suspendPayload },
        }),
      };
      outcome = Promise.resolve().then(() => work(attempt));
    }
    // An attempt that ignores its signal must still end, so the workflow can record the abort.
    const result = await new Promise<Awaited<typeof outcome>>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error('Task cancelled'));
        this.#notifyIfCancelled(args.taskKey);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      outcome.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
    if (result.status === 'completed') return result.result;

    const storage = await this.#manager.getStorage();
    const { tasks } = await this.#manager.listTasks({ agentId: this.#owner, toolCallId: args.taskKey, perPage: 1 });
    const row = tasks[0];
    const envelope = row && envelopeOf(row);
    if (!row || !envelope) throw new Error('MCP task row is gone');
    const keys = Object.keys(result.inputRequests);
    if (keys.length === 0) throw new Error('Task asked for input without any input request');
    const reused = keys.find(key => envelope.usedInputKeys.includes(key));
    if (reused !== undefined) throw new Error(`Input request key "${reused}" was already used by this task`);
    const next: BackgroundTaskEnvelope = {
      ...envelope,
      inputRequests: result.inputRequests,
      inputResponses: {},
      usedInputKeys: [...envelope.usedInputKeys, ...keys],
    };
    const written = await storage.updateTask(
      row.id,
      { metadata: next as unknown as Record<string, unknown> },
      { expectedStatus: 'running', expectedOwnerId: this.#manager.ownerId },
    );
    if (!written) throw new Error('MCP task is no longer running here');
    if (!options?.suspend) throw new Error('Background task runtime cannot suspend this task');
    await options.suspend(result.suspendPayload);
    return undefined;
  }
}
