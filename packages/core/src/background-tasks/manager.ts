import type { PubSub } from '../events/pubsub';
import type { Event, EventCallback } from '../events/types';
import type { Mastra } from '../index';
import type {
  BackgroundTask,
  BackgroundTaskManagerConfig,
  BackgroundTaskStatus,
  EnqueueOptions,
  EnqueueResult,
  ResumeOptions,
  TaskContext,
  TaskFilter,
  TaskPayload,
  TaskListResult,
  ToolExecutor,
  BackgroundTaskEvent,
  UpdateBackgroundTaskOptions,
} from './types';
import { BackgroundTaskWaitAbortedError } from './wait-aborted-error';
import {
  BACKGROUND_TASK_WORKFLOW_ID,
  RUN_ATTEMPT_STEP_PATH,
  nextAttemptStart,
  suspendedAttempt,
  toolSuspendPayload,
} from './workflow-id';

const TOPIC_DISPATCH = 'background-tasks';
const TOPIC_RESULT = 'background-tasks-result';
const WORKER_GROUP = 'background-task-workers';
const SHUTDOWN_GRACE_PERIOD_MS = 5_000;
const SHUTDOWN_ABORT_MESSAGE = 'Background task manager is shutting down';
const WORKER_TERMINATED_MESSAGE = 'Worker process terminated before task completed';
const TASK_OWNERSHIP_LOST_MESSAGE = 'Background task execution ownership was taken over by another worker';
const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;

function assertMaxDeliveryAttempts(value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Background task maxDeliveryAttempts must be an integer of at least 1 (received: ${value})`);
  }
}

function workflowRunError(result: { status: string; error?: unknown; tripwire?: { reason?: string } }): unknown {
  if (result.error !== undefined) return result.error;
  if (result.tripwire?.reason) return new Error(result.tripwire.reason);
  return new Error(`Background task workflow run ended with status '${result.status}'`);
}

function isTerminalStatus(status: BackgroundTaskStatus): boolean {
  switch (status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'timed_out':
      return true;
    case 'pending':
    case 'running':
    case 'suspended':
      return false;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

// Workflow results carry errors serialized to plain objects, not Error instances.
function toTaskError(err: unknown): { message: string; stack?: string } {
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') {
    const { message, stack } = err as { message: string; stack?: unknown };
    return typeof stack === 'string' ? { message, stack } : { message };
  }
  return { message: String(err) };
}

/** Pending rows each lapsed-pin sweep reads; later pages are read on later ticks. */
const PIN_SWEEP_PAGE_SIZE = 100;
// Bounds one running-row read even when `globalConcurrency` is unlimited.
const RUNNING_SWEEP_MAX_PAGE_SIZE = 1_000;

/** Test-only lower lease minimum; only ever lowers the default 3s. Read per manager, not at import. */
function minLeaseOverride(): number | undefined {
  const value = Number(process.env.MASTRA_BACKGROUND_TASKS_MIN_LEASE_MS);
  return Number.isFinite(value) && value > 0 && value < 3_000 ? value : undefined;
}

/**
 * Runs, persists, and recovers background tasks for one Mastra process.
 *
 * Several managers (processes or replicas) may share one storage backend.
 * Execution is owned through a lease persisted on each task record:
 *
 * - Identity: each manager has a random `ownerId` (`workerId`), so a restarted
 *   process is a new owner.
 * - Acquisition: `handleDispatch` claims a task with a compare-and-set on the
 *   observed status/owner/lease, writing `ownerId` and
 *   `leaseExpiresAt = now + leaseDurationMs`. Losers of a race skip the task.
 * - Renewal: the heartbeat renews owned leases every `leaseDurationMs / 3`,
 *   fenced on `running` + this owner. Workflow terminal writes carry the same
 *   fence, so a superseded owner cannot commit results.
 * - Expiry and adoption: `recoverStaleTasks` only reclaims a `running` task
 *   once its lease has expired (or was released on shutdown), fenced on the
 *   owner/lease it read so one manager wins. It re-runs when the earliest live
 *   lease lapses, and the periodic sweep in `#sweepLapsedPins` reclaims rows
 *   whose owner died later. `restart()` is the one deliberate takeover of a
 *   live lease.
 * - Loss: a failed renewal aborts the local run's signal when another owner
 *   holds the task or it was cancelled.
 *
 * Guarantee: at most one owner can commit a task's state at a time, except
 * for the shutdown rollback of an interrupted resume in `handleResume`, which is
 * conditional on status only. The tool
 * itself may still run more than once (stalled owner past its lease, crash
 * before the result is saved, explicit restart), so external side effects need
 * idempotency. Assumes storage applies `updateTask` conditions atomically and
 * that clock skew between managers is well below `leaseDurationMs`, since
 * `leaseExpiresAt` is written by the owner's clock and read by others'.
 */
export class BackgroundTaskManager {
  private pubsub!: PubSub;
  private readonly workerId = globalThis.crypto.randomUUID();
  private readonly processAffineDispatchTopic = `${TOPIC_DISPATCH}:${this.workerId}`;
  config: Required<
    Pick<
      BackgroundTaskManagerConfig,
      | 'globalConcurrency'
      | 'perAgentConcurrency'
      | 'backpressure'
      | 'defaultTimeoutMs'
      | 'recoverStaleTasksOnStart'
      | 'leaseDurationMs'
      | 'maxDeliveryAttempts'
    >
  > &
    BackgroundTaskManagerConfig;

  #mastra?: Mastra;

  // Per-task contexts — keyed by task ID, holds closures from the caller's stream.
  /** @internal — read by the workflow-engine step bodies in workflow.ts */
  taskContexts: Map<string, TaskContext> = new Map();

  // Static executors keyed by tool name. Populated by `Mastra` for every
  // registered tool, and by `BackgroundTaskWorker.#wireStaticTools` on
  // standalone worker processes. Used as the fallback for cross-process
  // dispatch where the producer's per-task closure (taskContexts) is not
  // visible — a remote worker resolves the tool by name instead.
  private staticExecutors: Map<string, ToolExecutor> = new Map();

  // Track active AbortControllers for running tasks (for cancellation + timeout)
  /** @internal — read by the workflow-engine step bodies in workflow.ts */
  activeAbortControllers: Map<string, AbortController> = new Map();

  // Process-affine executors are runtime closures and cannot participate in
  // storage-wide concurrency accounting. Keep their admission and queue
  // ownership local to the manager that owns the closure so abandoned rows
  // from another process cannot block them. Cross-process safety instead comes
  // from the persisted execution lease (see `ownedLeases`): a task is only
  // recoverable once its owner stops renewing the lease.
  private localReservations = new Map<string, string>();
  private localPendingTaskIds = new Set<string>();
  // Resumes requested with `onNoSlot: 'queue'` while no slot was free, keyed by
  // task ID. The rows stay `suspended`; `drainPending()` publishes them first.
  private localPendingResumes = new Map<string, { resumeData: unknown; suspendedAt: number | null }>();
  // Portable resumes this process has published that no worker has picked up
  // yet. The row stays `suspended` until `handleResume` runs, so storage-wide
  // running counts miss them; `checkConcurrency()` adds them back so one free
  // slot can't admit several queued resumes. Entries expire after a lease
  // duration in case the event is lost.
  private inFlightPortableResumes = new Map<string, { agentId: string; suspendedAt: number | null; until: number }>();
  private drainingPending = false;

  // Task IDs this manager currently holds an execution lease for. Populated on
  // a successful claim and drained by the lease heartbeat, which renews each
  // lease at `leaseDurationMs / 3`. A worker that dies stops renewing, so its
  // leases expire and other workers may safely reclaim the tasks.
  private ownedLeases = new Set<string>();
  // Pending task IDs enqueued with `pinToWorker`. Their rows carry this
  // manager's owner ID and a lease, renewed by the same heartbeat, so other
  // workers leave them alone until this manager claims them or dies.
  private pinnedPendingLeases = new Set<string>();
  private heartbeatInterval?: ReturnType<typeof setInterval>;
  // Shortest heartbeat / stale-recovery delay: 1s, unless a test lowered the lease minimum.
  readonly #timingFloorMs: number;

  // Pending follow-up pass for stale-task recovery. A running task whose lease
  // is still valid is left alone by a recovery scan, so if its owner died just
  // before that scan the task would otherwise stay 'running' until the next
  // process restart. This timer re-runs recovery once the earliest such lease
  // lapses, which lets a crashed owner's tasks settle without a restart.
  private staleRecoveryTimeout?: ReturnType<typeof setTimeout>;
  // Periodic scan for `running` and `pinToWorker` rows whose owner stopped renewing; see `#sweepLapsedPins`.
  private pinSweepInterval?: ReturnType<typeof setInterval>;
  private sweepingPins = false;
  // Page of pending rows the next pin sweep reads; see `#sweepLapsedPins`.
  private pinSweepPage = 0;
  // Page of running rows the next sweep reads; see `#sweepLapsedPins`.
  private runningSweepPage = 0;

  // Settlement chains of workflow runs started by this manager, plus the run
  // deletes they spawn. Shutdown drains these so they finish while storage is
  // still open — Mastra closes storage right after the manager stops.
  #settlingRuns = new Set<Promise<unknown>>();
  // What each task's tool suspended with, until `#storeSuspension` stores it.
  #suspendPayloads = new Map<string, unknown>();
  // Tasks whose run this worker resumed with an answer. The answer reaches the
  // tool only through that run, so a task handed back would ask again.
  #answering = new Set<string>();
  /** Identifies each `suspend()` call, so its suspend hook can tell which one was stored. */
  #suspendRequests = new Map<string, number>();
  #nextSuspendRequest = 0;
  // The last `onExecution` hook queued for each task; see `#queueExecutionHook`.
  #executionHooks = new Map<string, Promise<void>>();

  // Pubsub callbacks (kept for unsubscribe)
  private workerCallback?: EventCallback;
  private resultCallback?: EventCallback;

  private shuttingDown = false;

  // Cleanup interval handle
  private cleanupInterval?: ReturnType<typeof setInterval>;

  // Tracks the in-flight `init(pubsub)` so consumers can await readiness.
  // Mastra fires init as fire-and-forget in `#ensureBackgroundTaskManager`,
  // so without this any caller that hits `enqueue`/`resume`/`cancel`
  // before init completes races against worker subscription + workflow
  // registration. Public methods that depend on init await this promise
  // before doing work.
  private initPromise?: Promise<void>;

  // Serializes teardown and makes repeated shutdown calls safe. Shutdown may
  // race the constructor-owned, fire-and-forget init path, so cleanup must not
  // run until initialization has either completed or failed.
  private shutdownPromise?: Promise<void>;

  // Wall-clock deadline shared by every step of the teardown sequence. Set once
  // when shutdown begins; steps that start after it has passed fire their
  // cleanup without blocking on it.
  private shutdownDeadline?: number;

  constructor(config: BackgroundTaskManagerConfig = { enabled: false }) {
    const leaseDurationMs = config.leaseDurationMs ?? 30_000;
    // The heartbeat renews at `leaseDurationMs / 3`, floored to 1s. A lease
    // shorter than 3s therefore expires before it can be renewed, so reject it
    // rather than silently letting every task's lease lapse mid-run.
    //
    // Internal, for tests that prove lease expiry: MASTRA_BACKGROUND_TASKS_MIN_LEASE_MS
    // lowers that 3s minimum, and the 1s timing floor scales down with it, so
    // those tests wait milliseconds instead of seconds. Not a supported setting.
    const minLeaseMs = minLeaseOverride() ?? 3_000;
    this.#timingFloorMs = minLeaseMs / 3;
    if (!Number.isFinite(leaseDurationMs) || leaseDurationMs < minLeaseMs) {
      throw new Error(
        `BackgroundTaskManager leaseDurationMs must be a finite number of at least ${minLeaseMs}ms (received: ${leaseDurationMs})`,
      );
    }
    for (const [owner, limit] of Object.entries(config.perOwnerConcurrency ?? {})) {
      if (!Number.isFinite(limit) || limit < 1) {
        throw new Error(
          `BackgroundTaskManager perOwnerConcurrency["${owner}"] must be a finite number of at least 1 (received: ${limit})`,
        );
      }
    }
    const maxDeliveryAttempts = config.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
    assertMaxDeliveryAttempts(maxDeliveryAttempts);
    this.config = {
      ...config,
      globalConcurrency: config.globalConcurrency ?? 10,
      perAgentConcurrency: config.perAgentConcurrency ?? 5,
      backpressure: config.backpressure ?? 'queue',
      defaultTimeoutMs: config.defaultTimeoutMs ?? 300_000,
      recoverStaleTasksOnStart: config.recoverStaleTasksOnStart ?? true,
      leaseDurationMs,
      maxDeliveryAttempts,
    };
  }

  __registerMastra(mastra: Mastra) {
    this.#mastra = mastra;
  }

  /**
   * @internal — execution-lease owner identity for this manager process.
   * Persisted when a task is claimed so recovery can distinguish a live owner
   * from a dead one, and used by the workflow step bodies to fence their
   * terminal writes against a superseded owner.
   */
  get ownerId(): string {
    return this.workerId;
  }

  async getStorage() {
    const storage = this.#mastra?.getStorage();
    if (!storage) {
      throw new Error('Storage is not initialized');
    }
    const bgStore = await storage.getStore('backgroundTasks');
    if (!bgStore) {
      throw new Error('Background tasks storage is not available');
    }
    return bgStore;
  }

  async init(pubsub: PubSub): Promise<void> {
    if (this.shuttingDown) {
      throw new Error('BackgroundTaskManager is shutting down, cannot initialize');
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.#doInit(pubsub);
    return this.initPromise;
  }

  async #doInit(pubsub: PubSub): Promise<void> {
    this.pubsub = pubsub;

    const isProducerOnly = this.config.mode === 'producer';

    // Result listener: fan-out so all processes receive results.
    // Both producer and worker modes need this — the producer uses it
    // to receive completion/failure notifications for dispatched tasks.
    this.resultCallback = async (event: Event, ack?: () => Promise<void>) => {
      if (event.type === 'task.completed' || event.type === 'task.failed') {
        try {
          // Tracked so shutdown waits for the result's hooks, including a
          // failure it reported itself, before storage closes.
          const handling = this.handleResult(event);
          // Its errors still reach the pubsub through the await below.
          this.#trackSettlingRun(handling.catch(() => {}));
          await handling;
        } finally {
          await ack?.();
        }
        return;
      }
      if (event.type === 'task.cancelled') {
        try {
          await this.handleRemoteCancel(event.data.taskId);
        } finally {
          await ack?.();
        }
        return;
      }
      await ack?.();
    };

    if (!isProducerOnly) {
      // Worker: subscribes with group so only one worker processes each task.
      this.workerCallback = async (event: Event, ack?: () => Promise<void>) => {
        // A grouped delivery consumed while this process is shutting down must
        // remain unacked so a durable broker can redeliver it to a live worker.
        if (this.shuttingDown) return;

        let handled = true;
        if (event.type === 'task.dispatch' || event.type === 'task.restart') {
          handled = await this.handleDispatch(event);
        } else if (event.type === 'task.resume') {
          // Tracked so shutdown waits for a resume caught mid-preparation to
          // decline before storage closes.
          const resuming = this.handleResume(event);
          this.#trackSettlingRun(resuming);
          handled = await resuming;
        } else if (event.type === 'task.cancel') {
          this.handleCancel(event);
        }
        if (handled) await ack?.();
      };

      // Register the workflow BEFORE subscribing the worker so that any
      // dispatch event the worker picks up can immediately resolve the
      // workflow on Mastra. Reversing this order races: a publish that
      // arrives between `subscribe(TOPIC_DISPATCH)` and the workflow
      // registration triggers `__getInternalWorkflow` to throw
      // `Workflow with id __background-task not found`, the task stays at
      // `running` forever, and the dispatch is silently dropped.
      if (this.#mastra) {
        // Dynamic import breaks the static cycle:
        // agent → background-tasks → manager → workflow → workflows/evented →
        // workflows/index → agent. Static import works at runtime but during
        // module evaluation in test environments the cycle leaves `Workflow`
        // undefined when `evented/workflow.ts` evaluates its `class extends`.
        const { buildBackgroundTaskWorkflow } = await import('./workflow');
        const workflow = buildBackgroundTaskWorkflow(this);
        if (!this.#mastra.__hasInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID)) {
          // The `__background-task` workflow is typed against `EventedEngineType`
          // and a concrete input/output schema, while `__registerInternalWorkflow`
          // accepts the looser default `Workflow` shape. The cast is purely a
          // type-level bridge — the runtime value is a real Workflow.
          this.#mastra.__registerInternalWorkflow(
            workflow as unknown as Parameters<Mastra['__registerInternalWorkflow']>[0],
          );
        }
      }

      await this.pubsub.subscribe(TOPIC_DISPATCH, this.workerCallback, { group: WORKER_GROUP });
      await this.pubsub.subscribe(this.processAffineDispatchTopic, this.workerCallback);

      if (this.shuttingDown) {
        await this.#releaseLateInitSubscriptions([
          [TOPIC_DISPATCH, this.workerCallback],
          [this.processAffineDispatchTopic, this.workerCallback],
        ]);
        return;
      }
    }

    await this.pubsub.subscribe(TOPIC_RESULT, this.resultCallback);
    if (this.shuttingDown) {
      // Producer mode never registers a worker callback, so only include the
      // dispatch subscriptions when they actually exist.
      const lateSubscriptions: Array<[string, EventCallback]> = [];
      if (this.workerCallback) {
        lateSubscriptions.push([TOPIC_DISPATCH, this.workerCallback]);
        lateSubscriptions.push([this.processAffineDispatchTopic, this.workerCallback]);
      }
      lateSubscriptions.push([TOPIC_RESULT, this.resultCallback]);
      await this.#releaseLateInitSubscriptions(lateSubscriptions);
      return;
    }

    if (!isProducerOnly && this.config.recoverStaleTasksOnStart) {
      // Recover stale tasks from a previous process — only workers should
      // attempt recovery since they own execution. This runs after the result
      // subscription so this process's own `onTaskFailed` and stream
      // subscribers hear about the tasks recovery fails.
      await this.recoverStaleTasks();
      this.#startPinSweep();
    }

    // Start periodic cleanup if configured
    const cleanupConfig = this.config.cleanup;
    if (cleanupConfig && !this.shuttingDown) {
      const intervalMs = cleanupConfig.cleanupIntervalMs ?? 60_000;
      this.cleanupInterval = setInterval(() => {
        void this.cleanup().catch(error => {
          this.#mastra?.getLogger?.()?.warn('Background task cleanup failed:', error);
        });
      }, intervalMs);
    }

    // Renew execution leases while this process owns tasks. Idle managers do
    // nothing — the handler returns immediately when `ownedLeases` is empty.
    if (!this.shuttingDown) {
      this.#startLeaseHeartbeat();
    }
  }

  // --- Per-task context registration ---

  /**
   * Register per-task hooks (executor, stream emitter, result injector).
   * Called internally by createBackgroundTask or directly for advanced usage.
   */
  registerTaskContext(taskId: string, context: TaskContext): void {
    this.taskContexts.set(taskId, context);
  }

  /**
   * Remove per-task hooks. Called after task reaches terminal state.
   */
  deregisterTaskContext(taskId: string): void {
    this.taskContexts.delete(taskId);
  }

  /** @internal — called by the workflow step immediately before executor invocation. */
  registerActiveAbortController(taskId: string, controller: AbortController): boolean {
    if (this.shuttingDown) {
      controller.abort(new Error(SHUTDOWN_ABORT_MESSAGE));
      return false;
    }
    this.activeAbortControllers.set(taskId, controller);
    return true;
  }

  /** @internal — called by the workflow step when the task's tool calls `suspend()`. */
  noteSuspendRequested(taskId: string, suspendPayload: unknown): number {
    this.#suspendPayloads.set(taskId, suspendPayload);
    const request = ++this.#nextSuspendRequest;
    this.#suspendRequests.set(taskId, request);
    return request;
  }

  /** @internal — read by workflow error classification during graceful shutdown. */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Register a tool executor by tool name. Used for cross-process dispatch:
   * when a worker in a different process picks up a `task.dispatch` event,
   * it has no per-task closure (`taskContexts`) for that taskId, but it can
   * resolve the executor by tool name via this registry.
   */
  registerStaticExecutor(toolName: string, executor: ToolExecutor): void {
    if (this.staticExecutors.has(toolName)) {
      this.#mastra?.getLogger?.()?.debug?.(`Overwriting existing static executor for tool "${toolName}"`);
    }
    this.staticExecutors.set(toolName, executor);
  }

  /**
   * Symmetric to `registerStaticExecutor`. Called when a tool is removed
   * from `Mastra`.
   */
  unregisterStaticExecutor(toolName: string): void {
    this.staticExecutors.delete(toolName);
  }

  /**
   * Look up an executor by tool name. Read by the workflow-step body in
   * `workflow.ts:runAttemptStep` as a fallback when no per-task `TaskContext`
   * is registered (cross-process path).
   */
  getStaticExecutor(toolName: string): ToolExecutor | undefined {
    return this.staticExecutors.get(toolName);
  }

  // --- Core operations ---

  /**
   * Enqueue a task for background execution.
   * Prefer `createBackgroundTask()` which returns a self-contained handle.
   */
  async enqueue(payload: TaskPayload, context?: TaskContext, options?: EnqueueOptions): Promise<EnqueueResult> {
    if (this.shuttingDown) {
      throw new Error('BackgroundTaskManager is shutting down, cannot enqueue new tasks');
    }
    const pinned = options?.pinToWorker === true;
    if (pinned && !context) {
      // A portable row pinned here would be skipped by every other worker on
      // the shared dispatch topic while this process holds no closure for it.
      throw new Error('pinToWorker requires a task context');
    }
    if (context) this.#assertCanRunLocalTasks('enqueue');
    if (payload.maxDeliveryAttempts !== undefined) assertMaxDeliveryAttempts(payload.maxDeliveryAttempts);

    // Mastra fires `init` as fire-and-forget. If a caller hits enqueue
    // before init completes, the dispatch publish fires before the worker
    // subscribes and the event is dropped (or, worse, lands on a worker
    // whose Mastra hasn't yet registered the bg-task workflow → "Workflow
    // with id __background-task not found"). Await readiness up front.
    if (this.initPromise) await this.initPromise;

    const createdAt = new Date();
    const task: BackgroundTask = {
      id: this.#mastra?.generateId() ?? globalThis.crypto.randomUUID(),
      status: 'pending',
      toolName: payload.toolName,
      toolCallId: payload.toolCallId,
      args: payload.args,
      agentId: payload.agentId,
      threadId: payload.threadId,
      resourceId: payload.resourceId,
      runId: payload.runId,
      retryCount: 0,
      maxRetries: payload.maxRetries ?? this.config.defaultRetries?.maxRetries ?? 0,
      deliveryAttempts: 1,
      maxDeliveryAttempts: payload.maxDeliveryAttempts ?? this.config.maxDeliveryAttempts,
      timeoutMs: payload.timeoutMs ?? this.config.defaultTimeoutMs,
      createdAt,
      ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
      ...(pinned
        ? { ownerId: this.workerId, leaseExpiresAt: new Date(createdAt.getTime() + this.config.leaseDurationMs) }
        : {}),
    };

    // Register per-task context if provided
    if (context) {
      this.registerTaskContext(task.id, context);
    }

    const storage = await this.getStorage();
    await storage.createTask(task);
    if (pinned) this.pinnedPendingLeases.add(task.id);

    const isProcessAffine = Boolean(context);
    const canRun = isProcessAffine ? this.reserveLocalSlot(task) : await this.checkConcurrency(task.agentId);

    if (canRun) {
      try {
        await this.dispatch(task);
      } catch (error) {
        this.pinnedPendingLeases.delete(task.id);
        const failed = await storage.updateTask(
          task.id,
          {
            status: 'failed',
            error: { message: error instanceof Error ? error.message : String(error) },
            completedAt: new Date(),
            ...(pinned ? { ownerId: undefined, leaseExpiresAt: undefined } : {}),
          },
          { expectedStatus: 'pending' },
        );
        if (failed) {
          this.releaseLocalSlot(task.id);
          this.deregisterTaskContext(task.id);
          void this.drainPending();
        }
        throw error;
      }
      return { task };
    }

    // Backpressure
    switch (this.config.backpressure) {
      case 'reject':
        this.pinnedPendingLeases.delete(task.id);
        this.deregisterTaskContext(task.id);
        await storage.deleteTask(task.id);
        throw new Error(`Concurrency limit reached, cannot enqueue task for tool "${task.toolName}"`);

      case 'fallback-sync':
        this.pinnedPendingLeases.delete(task.id);
        this.deregisterTaskContext(task.id);
        await storage.deleteTask(task.id);
        return { task, fallbackToSync: true };

      case 'queue':
      default:
        // Queue ownership stays local. A persisted pending row does not carry
        // enough information to distinguish an invocation-bound closure from
        // a portable static executor in another process.
        this.localPendingTaskIds.add(task.id);
        return { task };
    }
  }

  async cancel(taskId: string): Promise<void> {
    return this.#cancel(taskId, 'request');
  }

  async #cancel(taskId: string, reason: 'request' | 'shutdown'): Promise<void> {
    if (this.initPromise) await this.initPromise;
    const storage = await this.getStorage();
    let task = await storage.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    while (true) {
      if (isTerminalStatus(task.status)) {
        return; // no-op for terminal states
      }
      // Shutdown leaves a suspended task resumable, and hands a running one
      // back for the next process to run when it may be delivered again. A
      // running task whose tool has already called `suspend()` is being
      // suspended, so it is kept too. Checked on every pass: a suspension that
      // wins the conditional write below is kept (#30226).
      if (
        reason === 'shutdown' &&
        (task.status === 'suspended' || (task.status === 'running' && this.#handsBackOnShutdown(task)))
      ) {
        return;
      }

      const previousStatus = task.status;
      const isProcessAffine = this.taskContexts.has(taskId);
      // Cancellation is an explicit operator action and may arrive from any
      // process, so it is fenced on status only — but it must drop the lease,
      // since the task is leaving `running` and no owner should keep renewing.
      const cancelled = await storage.updateTask(
        taskId,
        { status: 'cancelled', completedAt: new Date(), ownerId: undefined, leaseExpiresAt: undefined },
        { expectedStatus: previousStatus },
      );
      if (!cancelled) {
        task = await storage.getTask(taskId);
        if (!task) return;
        continue;
      }
      this.ownedLeases.delete(taskId);
      this.pinnedPendingLeases.delete(taskId);
      this.localPendingResumes.delete(taskId);

      if (previousStatus === 'pending') {
        this.localPendingTaskIds.delete(taskId);
        this.releaseLocalSlot(taskId);
      }

      if (previousStatus === 'running') {
        // Abort the running tool
        const controller = this.activeAbortControllers.get(taskId);
        if (controller) {
          controller.abort(new Error('Task cancelled'));
          this.activeAbortControllers.delete(taskId);
        }
      }

      if (previousStatus === 'running' || previousStatus === 'suspended') {
        await this.#cancelWorkflowRun(taskId);
      }

      const cancelledTask = await storage.getTask(taskId);
      if (cancelledTask) {
        await this.publishLifecycleEvent('task.cancelled', cancelledTask);
        try {
          await this.config.onTaskCancelled?.(cancelledTask);
        } catch (error) {
          this.#mastra
            ?.getLogger?.()
            ?.warn(`background-task cancellation callback failed for ${taskId}:`, error as any);
        }
        // Cancelling answers nothing, but the open request on the tool call
        // must go so a client doesn't offer to answer a dead task.
        if (previousStatus === 'suspended') await this.#clearOpenRequest(cancelledTask);
      }
      this.deregisterTaskContext(taskId);

      if (previousStatus === 'running') {
        // Route cancellation to the same process that owns an invocation-bound executor.
        const dispatchTopic = isProcessAffine ? this.processAffineDispatchTopic : TOPIC_DISPATCH;
        await this.pubsub.publish(dispatchTopic, {
          type: 'task.cancel',
          data: { taskId },
          runId: taskId,
        });
      }
      return;
    }
  }

  /**
   * Resume a suspended task. The tool executor must be re-registered via
   * `registerTaskContext(taskId, ...)` before calling this if the original
   * registration is gone (e.g. process restart) — the manager doesn't
   * rehydrate executor closures from storage.
   *
   * `resumeData` is forwarded to the tool's `execute` options on the
   * resumed run.
   */
  async resume(taskId: string, resumeData?: unknown, options?: ResumeOptions): Promise<BackgroundTask> {
    if (this.shuttingDown) {
      throw new Error('BackgroundTaskManager is shutting down, cannot resume tasks');
    }
    if (!this.#mastra) {
      throw new Error('Mastra is not registered with this manager');
    }

    if (this.initPromise) await this.initPromise;

    const storage = await this.getStorage();
    const task = await storage.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (task.status !== 'suspended') {
      throw new Error(`Cannot resume task in status '${task.status}' (expected 'suspended')`);
    }
    if (options?.suspendedAt !== undefined && new Date(options.suspendedAt).getTime() !== suspensionToken(task)) {
      throw new Error(`Cannot resume task "${taskId}": its suspension has changed since it was read`);
    }

    const isProcessAffine = this.taskContexts.has(taskId);
    if (isProcessAffine) this.#assertCanRunLocalTasks('resume');
    const canRun = isProcessAffine ? this.reserveLocalSlot(task) : await this.checkConcurrency(task.agentId);
    if (!canRun) {
      if (options?.onNoSlot === 'queue') {
        // The row stays `suspended` until a slot frees and `drainPending()`
        // publishes the resume. Only this process holds the queued resume, so
        // if it exits first the task is still a resumable suspended row.
        // The suspension token ties the queued data to this suspension: if the
        // task is resumed elsewhere and suspends again, the entry is dropped.
        this.localPendingResumes.set(taskId, { resumeData, suspendedAt: suspensionToken(task) });
        return task;
      }
      // By default resume sits outside the queue/fallback-sync paths — there's
      // no synchronous caller to fall back to, and silently leaving the task
      // suspended hides the failure from the caller. Throw and let the
      // caller retry once a slot frees.
      throw new Error(`Concurrency limit reached, cannot resume task "${taskId}" — retry once a slot is available`);
    }

    this.localPendingResumes.delete(taskId);
    await this.#publishResume(task, resumeData, isProcessAffine);
    return task;
  }

  async #publishResume(task: BackgroundTask, resumeData: unknown, isProcessAffine: boolean): Promise<void> {
    const taskId = task.id;
    if (this.shuttingDown) {
      if (isProcessAffine) this.releaseLocalSlot(taskId);
      throw new Error('BackgroundTaskManager is shutting down, cannot resume tasks');
    }
    // Resume publishes directly (not via dispatch()), so it needs its own
    // lazy worker start for the library-mode process-restart case.
    await this.#ensureExecutionWorkersStarted();

    // Resume invocation-bound executors on their owning manager. A task
    // without local context remains portable through the shared worker group.
    const dispatchTopic = isProcessAffine ? this.processAffineDispatchTopic : TOPIC_DISPATCH;
    try {
      await this.pubsub.publish(dispatchTopic, {
        type: 'task.resume',
        data: { taskId, resumeData, suspendedAt: suspensionToken(task) },
        runId: taskId,
      });
    } catch (error) {
      if (isProcessAffine) this.releaseLocalSlot(taskId);
      throw error;
    }
    if (!isProcessAffine) {
      this.inFlightPortableResumes.set(taskId, {
        agentId: task.agentId,
        suspendedAt: suspensionToken(task),
        until: Date.now() + this.config.leaseDurationMs,
      });
    }
  }

  /**
   * Re-dispatches a previously pending or running task. The tool executor is
   * re-registered via `registerTaskContext(taskId, ...)` because the original
   * registration is gone (e.g. process restart) — the manager doesn't
   * rehydrate executor closures from storage.
   *
   * Restarting a `running` task is an explicit takeover: the claim is fenced on
   * status only, so it succeeds even while another manager holds a live lease.
   * The previous owner's next renewal fails and aborts its run, but that run
   * may overlap this one until then. Restarting a `running` task whose owner's
   * lease lapsed replays an attempt its crashed worker lost, so it spends one
   * of `maxDeliveryAttempts` and fails the task when none is left.
   */
  async restart(taskId: string, context?: TaskContext): Promise<BackgroundTask> {
    if (this.shuttingDown) {
      throw new Error('BackgroundTaskManager is shutting down, cannot restart tasks');
    }
    if (!this.#mastra) {
      throw new Error('Mastra is not registered with this manager');
    }

    if (this.initPromise) await this.initPromise;

    const storage = await this.getStorage();
    const task = await storage.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (task.status !== 'pending' && task.status !== 'running') {
      throw new Error(`Cannot restart task in status '${task.status}' (expected 'pending' or 'running')`);
    }
    const isRestart = task.status === 'running';
    if (context || this.taskContexts.has(taskId)) this.#assertCanRunLocalTasks('restart');

    if (context) {
      this.registerTaskContext(task.id, context);
    }

    const isProcessAffine = this.taskContexts.has(taskId);
    const canRun = isProcessAffine ? this.reserveLocalSlot(task) : await this.checkConcurrency(task.agentId);
    if (!canRun) {
      // Restart sits outside the queue/fallback-sync paths — there's no
      // synchronous caller to fall back to, and silently leaving the task
      // running hides the failure from the caller. Throw and let the
      // caller retry once a slot frees.
      throw new Error(`Concurrency limit reached, cannot restart task "${taskId}" — retry once a slot is available`);
    }

    try {
      await this.dispatch(task, isRestart);
    } catch (error) {
      if (isProcessAffine) this.releaseLocalSlot(taskId);
      throw error;
    }

    return task;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const storage = await this.getStorage();
    return storage.getTask(taskId);
  }

  async listTasks(filter: TaskFilter = {}): Promise<TaskListResult> {
    const storage = await this.getStorage();
    return storage.listTasks(filter);
  }

  /**
   * Deletes old completed/failed/cancelled/timed_out task records from storage.
   */
  async cleanup(): Promise<void> {
    const completedTtlMs = this.config.cleanup?.completedTtlMs ?? 3_600_000;
    const failedTtlMs = this.config.cleanup?.failedTtlMs ?? 86_400_000;
    const now = Date.now();

    const storage = await this.getStorage();
    if (!storage.supportsTaskExpiry) {
      // Adapters written before `expiresAt` existed ignore `hasExpiresAt` and
      // treat an unknown `dateFilterBy` as `createdAt`, so the expiry pass
      // would delete every finished row. Keep the global TTLs only.
      await storage.deleteTasks({
        status: ['completed'],
        toDate: new Date(now - completedTtlMs),
        dateFilterBy: 'completedAt',
      });
      await storage.deleteTasks({
        status: ['failed', 'cancelled', 'timed_out'],
        toDate: new Date(now - failedTtlMs),
        dateFilterBy: 'completedAt',
      });
      return;
    }
    // Rows with their own `expiresAt` are retained until that deadline instead
    // of the global TTLs. Only terminal rows are deleted, so a live row is never
    // removed from under its lease owner.
    await storage.deleteTasks({
      status: ['completed', 'failed', 'cancelled', 'timed_out'],
      toDate: new Date(now),
      dateFilterBy: 'expiresAt',
    });

    await storage.deleteTasks({
      status: ['completed'],
      hasExpiresAt: false,
      toDate: new Date(now - completedTtlMs),
      dateFilterBy: 'completedAt',
    });

    await storage.deleteTasks({
      status: ['failed', 'cancelled', 'timed_out'],
      hasExpiresAt: false,
      toDate: new Date(now - failedTtlMs),
      dateFilterBy: 'completedAt',
    });
  }

  /**
   * Returns a promise that resolves when the next task from the given set
   * reaches a terminal state.
   */
  async waitForNextTask(
    taskIds: string[],
    options?: {
      timeoutMs?: number;
      onProgress?: (elapsedMs: number) => void;
      progressIntervalMs?: number;
      abortSignal?: AbortSignal;
    },
  ): Promise<BackgroundTask> {
    const storage = await this.getStorage();

    for (const id of taskIds) {
      const task = await storage.getTask(id);
      if (task && isTerminalStatus(task.status)) {
        return task;
      }
    }

    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let progressInterval: ReturnType<typeof setInterval> | undefined;
      let pollInterval: ReturnType<typeof setInterval> | undefined;

      const cleanup = () => {
        if (pollInterval) clearInterval(pollInterval);
        if (timeout) clearTimeout(timeout);
        if (progressInterval) clearInterval(progressInterval);
        options?.abortSignal?.removeEventListener('abort', handleAbort);
      };
      const handleAbort = () => {
        cleanup();
        reject(options?.abortSignal?.reason ?? new BackgroundTaskWaitAbortedError());
      };

      if (options?.abortSignal?.aborted) {
        handleAbort();
        return;
      }
      options?.abortSignal?.addEventListener('abort', handleAbort, { once: true });

      timeout = options?.timeoutMs
        ? setTimeout(() => {
            cleanup();
            reject(new Error('Timed out waiting for background task'));
          }, options.timeoutMs)
        : undefined;

      progressInterval = options?.onProgress
        ? setInterval(() => {
            options.onProgress!(Date.now() - startTime);
          }, options.progressIntervalMs ?? 3000)
        : undefined;

      pollInterval = setInterval(async () => {
        for (const id of taskIds) {
          const task = await storage.getTask(id);
          if (task && isTerminalStatus(task.status)) {
            cleanup();
            resolve(task);
            return;
          }
        }
      }, 50);
    });
  }

  /**
   * Returns a ReadableStream of all background task lifecycle events,
   * filtered by optional criteria. Intended to be piped directly to an SSE response.
   *
   * On connection, emits the current state of all non-terminal tasks as a snapshot,
   * then subscribes to live pubsub events for subsequent updates.
   *
   * Events include:
   * - `task.running` (status: 'running') — task picked up by a worker
   * - `task.completed` (status: 'completed') — task finished successfully
   * - `task.failed` (status: 'failed' or 'timed_out') — task errored or timed out
   * - `task.cancelled` (status: 'cancelled') — task was cancelled
   * - `task.suspended` (status: 'suspended') — task paused via `suspend()` from
   *   inside its tool executor; resume with `manager.resume(taskId, data)`
   * - `task.resumed` (status: 'running') — suspended task resumed
   *
   * The stream stays open until the caller's AbortSignal fires (client disconnect).
   *
   * Events are scoped to a resource: when `resourceId` is omitted, only tasks without a
   * `resourceId` are delivered. Pass `allResources: true` to receive events for every
   * resource (privileged consumers only — payloads include task args and results).
   */
  stream(options?: {
    agentId?: string;
    runId?: string;
    threadId?: string;
    resourceId?: string;
    taskId?: string;
    abortSignal?: AbortSignal;
    includeExisting?: boolean;
    allResources?: boolean;
  }): ReadableStream<Record<string, unknown>> {
    const manager = this;
    const pubsub = this.pubsub;
    const {
      agentId,
      runId,
      threadId,
      resourceId,
      abortSignal,
      taskId,
      includeExisting = true,
      allResources = false,
    } = options ?? {};
    const matchesResource = (taskResourceId: string | null | undefined) => {
      if (resourceId !== undefined) return taskResourceId === resourceId;
      return allResources || taskResourceId == null;
    };

    const EVENT_STATUS_MAP: Record<string, BackgroundTaskStatus> = {
      'task.running': 'running',
      'task.output': 'running',
      'task.completed': 'completed',
      'task.failed': 'failed',
      'task.cancelled': 'cancelled',
      'task.suspended': 'suspended',
      'task.resumed': 'running',
    };

    const CHUNK_EVENT_MAP: Record<string, string> = {
      'task.running': 'background-task-running',
      'task.output': 'background-task-output',
      'task.completed': 'background-task-completed',
      'task.failed': 'background-task-failed',
      'task.cancelled': 'background-task-cancelled',
      'task.suspended': 'background-task-suspended',
      'task.resumed': 'background-task-resumed',
    };

    return new ReadableStream({
      async start(controller) {
        // 1. Subscribe to live events first (so we don't miss anything between snapshot and subscribe)
        const handler = async (event: Event) => {
          const status = EVENT_STATUS_MAP[event.type];
          if (!status) return;

          const data = event.data;
          if (agentId && data.agentId !== agentId) return;
          if (runId && data.runId !== runId) return;
          if (threadId && data.threadId !== threadId) return;
          if (!matchesResource(data.resourceId)) return;
          if (taskId && data.taskId !== taskId) return;

          const payload: Record<string, unknown> = {
            taskId: data.taskId,
            toolName: data.toolName,
            toolCallId: data.toolCallId,
            agentId: data.agentId,
            runId: data.runId,
          };

          switch (event.type) {
            case 'task.running':
              payload.startedAt = data.startedAt;
              payload.args = data.args;
              break;
            case 'task.completed':
              payload.completedAt = data.completedAt;
              payload.result = data.result;
              break;
            case 'task.failed':
              payload.completedAt = data.completedAt;
              payload.error = data.error;
              break;
            case 'task.cancelled':
              payload.completedAt = data.completedAt;
              break;
            case 'task.output':
              payload.payload = data.chunk;
              break;
            case 'task.suspended':
              payload.suspendPayload = data.suspendPayload;
              payload.suspendedAt = data.suspendedAt;
              payload.args = data.args;
              break;
            case 'task.resumed':
              payload.startedAt = data.startedAt;
              payload.args = data.args;
              break;
          }

          try {
            controller.enqueue({
              type: CHUNK_EVENT_MAP[event.type],
              payload,
            });
          } catch {
            // Controller closed
          }
        };

        await pubsub.subscribe(TOPIC_RESULT, handler);

        const close = () => {
          void pubsub.unsubscribe(TOPIC_RESULT, handler);
          try {
            controller.close();
          } catch {
            // Already closed
          }
        };
        if (abortSignal?.aborted) {
          close();
          return;
        }
        abortSignal?.addEventListener('abort', close, { once: true });

        // 2. Emit snapshot of existing in-flight tasks (running + suspended).
        if (!includeExisting) return;
        try {
          const storage = await manager.getStorage();
          if (taskId) {
            const task = await storage.getTask(taskId);
            if (task && task.status === 'running' && matchesResource(task.resourceId)) {
              controller.enqueue({
                type: 'background-task-running',
                payload: {
                  taskId: task.id,
                  toolName: task.toolName,
                  toolCallId: task.toolCallId,
                  agentId: task.agentId,
                  runId: task.runId,
                  startedAt: task.startedAt,
                  args: task.args,
                },
              });
            }
          } else {
            const { tasks: existing } = await storage.listTasks({
              agentId,
              runId,
              threadId,
              resourceId,
              status: ['running'],
            });

            for (const task of existing) {
              if (abortSignal?.aborted) break;
              if (!matchesResource(task.resourceId)) continue;
              try {
                controller.enqueue({
                  type: 'background-task-running',
                  payload: {
                    taskId: task.id,
                    toolName: task.toolName,
                    toolCallId: task.toolCallId,
                    agentId: task.agentId,
                    runId: task.runId,
                    startedAt: task.startedAt,
                    args: task.args,
                  },
                });
              } catch {
                break;
              }
            }
          }
        } catch {
          // Storage not available — continue with live events only
        }
      },
    });
  }

  /**
   * @param options.deadline - Absolute wall-clock deadline (ms since epoch) to
   *   bound teardown by. `Mastra.shutdown()` passes the deadline shared with
   *   its workflow drain so the two do not stack. Defaults to
   *   `SHUTDOWN_GRACE_PERIOD_MS` from now when called standalone.
   */
  shutdown(options?: { deadline?: number }): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownDeadline = options?.deadline ?? Date.now() + SHUTDOWN_GRACE_PERIOD_MS;
    this.shutdownPromise = this.#shutdown();
    return this.shutdownPromise;
  }

  async #shutdown(): Promise<void> {
    // Stop an already-running cleanup loop immediately. Init may still be in
    // flight and install one later, so repeat this check after awaiting it.
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }

    // `Mastra` starts init without awaiting it. Give initialization a bounded
    // chance to settle; if it completes later, #doInit observes shuttingDown
    // and releases any subscription it installed after this teardown pass.
    // Initialization failures are handled by Mastra's original init catch.
    if (this.initPromise) {
      await this.#waitForShutdownStep(
        'background task manager initialization',
        this.initPromise.catch(() => {}),
      );
    }

    // Abort user code first, without waiting on storage or a remote broker.
    // Retryable running tasks intentionally remain `running` in storage so
    // the next process can recover them through recoverStaleTasks(). Tasks
    // without retries retain the existing terminal cancellation behavior.
    // Snapshot the held leases now: waiting for runs to settle below removes
    // them from `ownedLeases`, but their leases still need handing back.
    const leasesToRelease = new Set(this.ownedLeases);
    const activeTaskIds = [...this.activeAbortControllers.keys()];
    this.#abortActiveControllers();
    const cancellationResults = await this.#waitForShutdownStep(
      'background task cancellation',
      Promise.allSettled(activeTaskIds.map(taskId => this.#cancelTaskForShutdown(taskId))),
    );
    cancellationResults?.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.#mastra
          ?.getLogger?.()
          ?.warn(`Failed to cancel background task ${activeTaskIds[index]} during shutdown:`, result.reason as any);
      }
    });

    // Aborted runs settle asynchronously and then delete their workflow run.
    // Let them finish while storage is still open — Mastra closes it as soon
    // as this returns. Re-snapshot because a settling run adds its delete.
    const awaitedRuns = new Set<Promise<unknown>>();
    for (;;) {
      const pending = [...this.#settlingRuns].filter(run => !awaitedRuns.has(run));
      if (pending.length === 0) break;
      pending.forEach(run => awaitedRuns.add(run));
      const settled = await this.#waitForShutdownStep('background task run settlement', Promise.allSettled(pending));
      if (!settled) break;
    }

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }

    const subscriptions: Array<[string, EventCallback]> = [];
    if (this.workerCallback) {
      subscriptions.push([TOPIC_DISPATCH, this.workerCallback]);
      subscriptions.push([this.processAffineDispatchTopic, this.workerCallback]);
    }
    if (this.resultCallback) subscriptions.push([TOPIC_RESULT, this.resultCallback]);
    const unsubscribeResults = await this.#waitForShutdownStep(
      'background task subscription cleanup',
      Promise.allSettled(subscriptions.map(([topic, callback]) => this.pubsub.unsubscribe(topic, callback))),
    );
    unsubscribeResults?.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.#mastra
          ?.getLogger?.()
          ?.warn(
            `Failed to unsubscribe from ${subscriptions[index]?.[0]} during background task shutdown:`,
            result.reason,
          );
      }
    });

    // Defensive final sweep for any workflow attempt that was already between
    // awaits when shutdown began. New registrations are rejected atomically by
    // registerActiveAbortController().
    this.#abortActiveControllers();

    this.taskContexts.clear();
    this.localReservations.clear();
    this.localPendingTaskIds.clear();
    this.localPendingResumes.clear();
    this.inFlightPortableResumes.clear();
    this.staticExecutors.clear();

    // Stop renewing leases and hand back the ones still held so another worker
    // can recover and re-run those tasks immediately instead of waiting for the
    // lease to expire. Best-effort: storage may already be gone.
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
    if (this.staleRecoveryTimeout) {
      clearTimeout(this.staleRecoveryTimeout);
      this.staleRecoveryTimeout = undefined;
    }
    if (this.pinSweepInterval) {
      clearInterval(this.pinSweepInterval);
      this.pinSweepInterval = undefined;
    }
    for (const taskId of this.ownedLeases) leasesToRelease.add(taskId);
    this.ownedLeases.clear();
    if (leasesToRelease.size > 0) {
      const ownedTaskIds = [...leasesToRelease];
      try {
        const storage = await this.getStorage();
        // Fenced on `ownerId` so a task already reclaimed or finished elsewhere
        // is left alone. Bounded by the shared shutdown deadline so a slow store
        // cannot stall teardown; any lease left unreleased expires on its own.
        await this.#waitForShutdownStep(
          'background task lease release',
          Promise.allSettled(
            ownedTaskIds.map(taskId =>
              storage.updateTask(
                taskId,
                // A task still storing its suspension keeps its owner: with the
                // claim's `startedAt`, it names the attempt whose saved
                // suspension recovery restores (#30226).
                this.#suspendPayloads.has(taskId)
                  ? { leaseExpiresAt: undefined }
                  : { ownerId: undefined, leaseExpiresAt: undefined },
                { expectedOwnerId: this.workerId },
              ),
            ),
          ),
        );
      } catch {
        // Storage unavailable — leases expire on their own.
      }
    }
    if (this.pinnedPendingLeases.size > 0) {
      const pinnedTaskIds = [...this.pinnedPendingLeases];
      this.pinnedPendingLeases.clear();
      try {
        const storage = await this.getStorage();
        // Expire the lease but keep the owner: the work this pin stood for is
        // abandoned, so peers recover the row now as a lost attempt (consuming a
        // retry or failing) rather than as fresh, never-run work.
        await this.#waitForShutdownStep(
          'background task pinned lease release',
          Promise.allSettled(
            pinnedTaskIds.map(taskId =>
              storage.updateTask(
                taskId,
                { leaseExpiresAt: new Date() },
                { expectedStatus: 'pending', expectedOwnerId: this.workerId },
              ),
            ),
          ),
        );
      } catch {
        // Storage unavailable — leases expire on their own.
      }
    }
    if (this.initPromise) {
      await this.#waitForShutdownStep('background task pubsub flush', this.pubsub.flush());
    }
  }

  async #cancelTaskForShutdown(taskId: string): Promise<void> {
    const storage = await this.getStorage();
    const task = await storage.getTask(taskId);
    if (task?.status !== 'running') {
      await this.#cancel(taskId, 'shutdown');
      return;
    }
    if (this.#handsBackOnShutdown(task)) return;
    // The task may not be delivered again, so it ends the way a crash ends it
    // rather than looking like a user cancel.
    const fence = { expectedStatus: 'running' as const, expectedOwnerId: this.workerId };
    if (await this.#failTerminated(storage, taskId, fence, { runLocalHooks: true })) {
      this.ownedLeases.delete(taskId);
      await this.#cancelWorkflowRun(taskId);
    }
  }

  /**
   * Whether shutdown hands a running task back with its lease for the next
   * process to run. That costs neither budget: a clean shutdown isn't a
   * failure. A task out of deliveries, such as one with `maxDeliveryAttempts: 1`
   * that must never run twice, isn't handed back, and neither is one running
   * an answer, which the next process couldn't give its tool. One whose tool
   * already called `suspend()` keeps its question (#30226).
   */
  #handsBackOnShutdown(task: BackgroundTask): boolean {
    return (
      this.#suspendPayloads.has(task.id) || (!this.#answering.has(task.id) && this.#nextDelivery(task) !== undefined)
    );
  }

  /**
   * Cancels a task's background-task workflow run, so workflow storage
   * reflects the task's end and any stored suspended snapshot is cleaned up.
   */
  async #cancelWorkflowRun(taskId: string): Promise<void> {
    if (!this.#mastra) return;
    try {
      const workflow = this.#mastra.__getInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID);
      const wrapper = await workflow.createRun({ runId: taskId });
      await wrapper.cancel();
    } catch (err) {
      this.#mastra?.getLogger?.()?.warn(`background-task workflow cancel failed for ${taskId}:`, err as any);
    }
  }

  #abortActiveControllers(): void {
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort(new Error(SHUTDOWN_ABORT_MESSAGE));
    }
    this.activeAbortControllers.clear();
  }

  /**
   * Await one teardown step against the shutdown-wide deadline. Callers pass an
   * already-started promise, so a step that finds the budget spent still runs —
   * it just stops blocking the rest of teardown, which keeps cleanup
   * best-effort while bounding `#shutdown()` as a whole.
   */
  async #waitForShutdownStep<T>(description: string, promise: Promise<T>): Promise<T | undefined> {
    const remainingMs = this.#remainingShutdownBudgetMs();
    if (remainingMs <= 0) {
      void promise.catch(() => {});
      this.#mastra?.getLogger?.()?.warn(`${description} left running in the background: the shutdown budget is spent`);
      return undefined;
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let outcome: { status: 'settled'; value: T } | { status: 'timed-out' };
    try {
      outcome = await Promise.race([
        promise.then(value => ({ status: 'settled' as const, value })),
        new Promise<{ status: 'timed-out' }>(resolve => {
          timeoutHandle = setTimeout(() => resolve({ status: 'timed-out' }), remainingMs);
        }),
      ]);
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn(`${description} failed during shutdown:`, error as any);
      return undefined;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (outcome.status === 'timed-out') {
      this.#mastra
        ?.getLogger?.()
        ?.warn(`${description} exhausted the remaining ${remainingMs}ms of the graceful shutdown budget`);
      return undefined;
    }
    return outcome.value;
  }

  #remainingShutdownBudgetMs(): number {
    // No deadline means this ran outside `shutdown()`; fall back to the full
    // budget rather than treating the step as already expired.
    if (this.shutdownDeadline === undefined) return SHUTDOWN_GRACE_PERIOD_MS;
    return this.shutdownDeadline - Date.now();
  }

  async #releaseLateInitSubscriptions(subscriptions: Array<[string, EventCallback]>): Promise<void> {
    const results = await this.#waitForShutdownStep(
      'late background task subscription cleanup',
      Promise.allSettled(subscriptions.map(([topic, callback]) => this.pubsub.unsubscribe(topic, callback))),
    );
    results?.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.#mastra
          ?.getLogger?.()
          ?.warn(`Failed to release late ${subscriptions[index]?.[0]} subscription after shutdown:`, result.reason);
      }
    });
  }

  // --- Internal ---

  /**
   * A task with a registered context runs from this process's closures, so it
   * is published to this process's own dispatch topic. A producer-mode manager
   * never consumes that topic, and no other process can run those closures, so
   * the task would sit unclaimed (#31089). Refuse before anything is persisted
   * or published; agent runs then execute the tool without a background task.
   */
  #assertCanRunLocalTasks(action: 'enqueue' | 'restart' | 'resume'): void {
    if (this.config.mode !== 'producer') return;
    throw new Error(
      `Cannot ${action} a background task with an in-process executor: this process doesn't run background tasks ` +
        `(workers are disabled or MASTRA_WORKERS excludes backgroundTasks), and other processes can't run its executor. ` +
        `Run the backgroundTasks worker on this process, or pass \`disableBackgroundTasks: true\` to agent runs here so their tools run inline. ` +
        `Tasks enqueued directly can omit the task context to let a dedicated worker run the tool by name.`,
    );
  }

  /**
   * Lazily start Mastra's execution workers before publishing. In "library
   * mode" nothing ever calls `mastra.startWorkers()`, so the evented
   * `__background-task` workflow started by `handleDispatch` would publish
   * to the `workflows` topic with no consumer and the task would sit at
   * `running` forever (#19339). A no-op once workers are running; honors the
   * `workers: false` / `MASTRA_WORKERS` opt-outs.
   *
   * Startup failures are logged but don't abort the publish — in distributed
   * topologies a remote worker on the shared broker can still pick the task
   * up, and throwing here would also abort `drainPending()` /
   * `recoverStaleTasks()` loops.
   */
  async #ensureExecutionWorkersStarted(): Promise<void> {
    if (this.shuttingDown) return;
    if (!this.#mastra) return;
    try {
      await this.#mastra.__ensureExecutionWorkersStarted();
    } catch (err) {
      this.#mastra.getLogger?.()?.error('Failed to start execution workers for background task', err as any);
    }
  }

  private async dispatch(task: BackgroundTask, isRestart?: boolean): Promise<void> {
    if (this.shuttingDown) return;
    await this.#ensureExecutionWorkersStarted();

    // Invocation-bound executors are closures owned by this manager and cannot
    // run in another process. Static executors remain portable and use the
    // shared competing-consumer topic.
    const dispatchTopic = this.taskContexts.has(task.id) ? this.processAffineDispatchTopic : TOPIC_DISPATCH;
    await this.pubsub.publish(dispatchTopic, {
      type: 'task.dispatch',
      data: {
        taskId: task.id,
        toolName: task.toolName,
        toolCallId: task.toolCallId,
        args: task.args,
        agentId: task.agentId,
        threadId: task.threadId,
        resourceId: task.resourceId,
        timeoutMs: task.timeoutMs,
        maxRetries: task.maxRetries,
        runId: task.runId,
        isRestart,
      },
      runId: task.id,
    });
  }

  /**
   * Handles a task.dispatch and task.restart events.
   * Both events are similar, but the latter is used to restart a running task.
   */
  private async handleDispatch(event: Event): Promise<boolean> {
    if (this.shuttingDown) return false;
    const { taskId, isRestart } = event.data;
    const deliveryAttempt = event.deliveryAttempt ?? 1;

    const storage = await this.getStorage();
    if (this.shuttingDown) return false;
    const task = await storage.getTask(taskId);
    if (this.shuttingDown) return false;
    if (!task || task.status === 'cancelled') {
      this.releaseLocalSlot(taskId);
      this.deregisterTaskContext(taskId);
      return true;
    }

    const isRunningRedelivery = task.status === 'running' && deliveryAttempt > 1;
    const canDispatch = isRestart ? task.status === 'running' : task.status === 'pending' || isRunningRedelivery;

    if (!canDispatch) {
      // The task moved to a state this delivery cannot start. Acknowledge the
      // stale event without clearing its context: suspended tasks still need
      // that context to resume, and terminal result hooks may still be running.
      return true;
    }

    if (isRunningRedelivery && this.#isHeld(task, Date.now())) {
      // The task's owner still holds it (see `#takeoverAt`), so taking it over
      // here could double-run it or skip its backoff. A duplicate delivery for a
      // run this worker already tracks is acknowledged; any other case is left
      // unacked so the broker redelivers it once the task can be taken over.
      return task.ownerId === this.workerId;
    }
    // A worker that died after saving its run's suspension, but before storing
    // the task as suspended, left a question that can still be answered.
    // Restore it rather than run the tool again. One that died running an
    // answer fails the task instead of asking again.
    if (
      isRunningRedelivery &&
      !isRestart &&
      (await this.#recoverSavedSuspension(storage, task, {
        expectedStatus: 'running',
        expectedOwnerId: task.ownerId ?? null,
        expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
      }))
    ) {
      return true;
    }

    if (task.status === 'pending' && task.ownerId && task.ownerId !== this.workerId) {
      // Pinned to another worker (`pinToWorker`), which holds the work for it.
      // Claiming it here would run the task twice. If that worker dies, stale
      // recovery accounts for the lost attempt and re-dispatches the row.
      return true;
    }
    // A row pinned to this worker is claimed fenced on the owner alone: the
    // heartbeat may renew its lease between the read above and this write.
    const pinnedHere = task.status === 'pending' && task.ownerId === this.workerId;

    // Count deliveries from the task row, not the message's delivery count:
    // deliveries refused above on a live lease raise that count without
    // running anything. As in stale recovery (`#reclaimLapsedRunning`), taking
    // over a running task whose owner is still set means its worker died
    // mid-run, which spends a delivery; a clean shutdown clears the owner to
    // hand the task back, which costs nothing. A pending task's earlier
    // delivery was declined before it started, so it keeps its count too. A
    // restart (a durable step redelivered after its worker died) replays a
    // lost attempt the same way once the owner's lease lapsed; restarting a
    // task its owner still holds is a deliberate takeover and spends nothing.
    const handedBack = !task.ownerId;
    const ownerLapsed = !!task.leaseExpiresAt && task.leaseExpiresAt.getTime() <= Date.now();
    const takesOverCrashedRun = !handedBack && (isRestart ? ownerLapsed : isRunningRedelivery);
    const lostDelivery = takesOverCrashedRun ? this.#spendLostDelivery(task) : undefined;
    if (takesOverCrashedRun && !lostDelivery) {
      // The task's worker died mid-run and its attempt has no deliveries left.
      // Fail it, as stale recovery does for a lapsed `running` row
      // (`#reclaimLapsedRunning`), instead of running it again because the
      // broker handed its dispatch to another worker. Without this, a task
      // that kills its worker is re-run on every takeover.
      await this.#failTerminated(storage, taskId, {
        expectedStatus: 'running',
        expectedOwnerId: task.ownerId ?? null,
        expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
      });
      return true;
    }
    // Claim execution ownership with an expiring lease. The compare-and-set on
    // the previously observed owner/lease fences concurrent dispatchers: when
    // two workers race for the same pending task, only the first claim wins and
    // the loser acknowledges without starting a second execution. An explicit
    // restart of a live lease skips the owner fence — the caller is
    // deliberately asking this worker to take the task over from whoever ran
    // it before. Taking over a crashed run keeps the fence, so the delivery it
    // spends is spent once even when stale recovery races it.
    const started = await storage.updateTask(
      taskId,
      {
        status: 'running',
        startedAt: nextAttemptStart(task.startedAt),
        ...lostDelivery,
        ownerId: this.workerId,
        leaseExpiresAt: new Date(Date.now() + this.config.leaseDurationMs),
      },
      isRestart && !takesOverCrashedRun
        ? { expectedStatus: task.status }
        : pinnedHere
          ? { expectedStatus: 'pending', expectedOwnerId: this.workerId }
          : {
              expectedStatus: task.status,
              expectedOwnerId: task.ownerId ?? null,
              expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
            },
    );
    if (!started) return true;
    this.pinnedPendingLeases.delete(taskId);
    this.ownedLeases.add(taskId);
    if (this.shuttingDown) return false;

    // Publish running lifecycle event (fan-out, for stream consumers)
    const runningTask = await storage.getTask(taskId);
    if (!runningTask || runningTask.status !== 'running') return true;
    await this.publishLifecycleEvent('task.running', runningTask);
    if (this.shuttingDown) return false;

    // Fire-and-forget the workflow run; the workflow step body owns
    // executor invocation, retries, and suspend/resume. The local
    // execution hook still runs here so callers see `onExecution` fire.
    if (!this.#mastra) {
      this.releaseLocalSlot(taskId);
      this.ownedLeases.delete(taskId);
      const markedFailed = await storage.updateTask(
        taskId,
        {
          status: 'failed',
          error: { message: 'Mastra is not registered with this background task manager' },
          completedAt: new Date(),
          ownerId: undefined,
          leaseExpiresAt: undefined,
        },
        { expectedStatus: 'running', expectedOwnerId: this.workerId },
      );
      if (markedFailed) {
        const failedTask = await storage.getTask(taskId);
        if (failedTask?.status === 'failed') await this.publishLifecycleEvent('task.failed', failedTask);
      }
      void this.drainPending();
      return true;
    }

    try {
      if (runningTask) void this.#queueExecutionHook(taskId, () => this.runLocalExecutionHook(runningTask)).ran;
      const workflow = this.#mastra.__getInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID);
      const prevWorkflowRun = isRestart ? await workflow.getWorkflowRunById(taskId) : undefined;
      if (this.shuttingDown) return false;
      const shouldRestart = isRestart && prevWorkflowRun?.status === 'running';
      const run = await workflow.createRun({ runId: taskId });
      if (this.shuttingDown) return false;
      const runPromise = shouldRestart ? run.restart() : run.start({ inputData: { taskId } });
      const action = shouldRestart ? 'restart' : 'start';
      const settled = { released: false };
      this.#trackSettlingRun(
        runPromise
          .then(
            result => {
              if (result.status === 'suspended') return this.#storeSuspension(workflow, taskId, action, settled);
              return this.#settleEndedRun(workflow, taskId, action, result);
            },
            err => this.failUnsettledTask(taskId, action, err),
          )
          .finally(() => {
            // The run has settled (suspended or terminal), so this worker no
            // longer owns the lease: stop renewing it.
            if (!settled.released) this.#releaseRun(taskId);
            void this.drainPending();
          }),
      );
    } catch (error) {
      this.releaseLocalSlot(taskId);
      this.ownedLeases.delete(taskId);
      const markedFailed = await storage.updateTask(
        taskId,
        {
          status: 'failed',
          error: { message: error instanceof Error ? error.message : String(error) },
          completedAt: new Date(),
          ownerId: undefined,
          leaseExpiresAt: undefined,
        },
        { expectedStatus: 'running', expectedOwnerId: this.workerId },
      );
      if (markedFailed) {
        const failedTask = await storage.getTask(taskId);
        if (failedTask?.status === 'failed') await this.publishLifecycleEvent('task.failed', failedTask);
      }
      void this.drainPending();
    }
    return true;
  }

  /**
   * Handles a task.resume event. Mirrors the workflow branch of handleDispatch
   * but resumes an existing run from its suspended snapshot instead of starting
   * a fresh one. Concurrency gating, suspended-status validation, and the
   * `task.resumed` lifecycle publish all happen here so a different process
   * than the one that suspended the task can drive the resume.
   */
  private async handleResume(event: Event): Promise<boolean> {
    if (this.shuttingDown) return false;
    const { taskId, resumeData } = event.data;
    // The suspension this event answers. Absent on events published by an
    // older version, which fall back to the status-only check.
    const answers: number | null | undefined = event.data.suspendedAt;
    this.inFlightPortableResumes.delete(taskId);

    const storage = await this.getStorage();
    if (this.shuttingDown) return false;
    const task = await storage.getTask(taskId);
    if (this.shuttingDown) return false;
    if (!task || task.status !== 'suspended' || (answers !== undefined && suspensionToken(task) !== answers)) {
      // Either gone, already resumed/cancelled by another worker, or resumed
      // and suspended again — this event's data answers an earlier
      // suspension. Drop it.
      this.releaseLocalSlot(taskId);
      void this.drainPending();
      return true;
    }
    const resumed = await storage.updateTask(
      taskId,
      {
        status: 'running',
        startedAt: nextAttemptStart(task.startedAt),
        suspendPayload: undefined,
        suspendedAt: undefined,
        ownerId: this.workerId,
        leaseExpiresAt: new Date(Date.now() + this.config.leaseDurationMs),
      },
      { expectedStatus: 'suspended', expectedSuspendedAt: task.suspendedAt ?? null },
    );
    if (!resumed) {
      this.releaseLocalSlot(taskId);
      void this.drainPending();
      return true;
    }
    // This suspension is answered; a resume queued here for it is now stale.
    this.localPendingResumes.delete(taskId);
    this.ownedLeases.add(taskId);
    const resumedTask = await storage.getTask(taskId);
    if (resumedTask) {
      await this.publishLifecycleEvent('task.resumed', resumedTask);
      // The suspension is answered: let the caller drop its open request from
      // the tool call before the run can suspend again.
      await this.#clearOpenRequest(resumedTask);
    }

    if (!this.#mastra) {
      this.releaseLocalSlot(taskId);
      void this.drainPending();
      return true;
    }
    const workflow = this.#mastra.__getInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID);
    // `createRun({ runId })` reattaches to the existing snapshot when given a
    // stable runId — we don't want a fresh run.
    const run = await workflow.createRun({ runId: taskId });
    if (this.shuttingDown) {
      // Starting the run now would outlive shutdown and leave the task
      // `running`, where recovery restarts it from scratch. Put it back to
      // `suspended` and leave the event unacked so the resume can be retried.
      this.ownedLeases.delete(taskId);
      this.releaseLocalSlot(taskId);
      await storage
        .updateTask(
          taskId,
          {
            status: 'suspended',
            startedAt: task.startedAt,
            suspendPayload: task.suspendPayload,
            suspendedAt: task.suspendedAt,
            ownerId: undefined,
            leaseExpiresAt: undefined,
          },
          { expectedStatus: 'running' },
        )
        .catch(error => {
          this.#mastra
            ?.getLogger?.()
            ?.warn(`Failed to restore suspended background task ${taskId} during shutdown:`, error);
        });
      return false;
    }
    const settled = { released: false };
    this.#answering.add(taskId);
    this.#trackSettlingRun(
      run
        .resume({ resumeData })
        .then(
          result => {
            if (result.status === 'suspended') return this.#storeSuspension(workflow, taskId, 'resume', settled);
            return this.#settleEndedRun(workflow, taskId, 'resume', result);
          },
          err => this.failUnsettledTask(taskId, 'resume', err),
        )
        .finally(() => {
          // The resumed run has settled (suspended or terminal): stop renewing
          // the lease this worker held for it.
          if (!settled.released) this.#releaseRun(taskId);
          void this.drainPending();
        }),
    );
    return true;
  }

  /** Track a run settlement (or its follow-up delete) so shutdown can drain it before storage closes. */
  #trackSettlingRun(promise: Promise<unknown>): void {
    const tracked = promise.finally(() => this.#settlingRuns.delete(tracked));
    this.#settlingRuns.add(tracked);
    void tracked.catch(error => {
      this.#mastra?.getLogger?.()?.error('Background task workflow run settlement failed:', error);
    });
  }

  /** Stops renewing a task's lease and frees its slot once its run no longer runs it. */
  #releaseRun(taskId: string): void {
    this.#answering.delete(taskId);
    this.#suspendPayloads.delete(taskId);
    this.#suspendRequests.delete(taskId);
    this.ownedLeases.delete(taskId);
    this.releaseLocalSlot(taskId);
  }

  /**
   * Stores a task as `suspended` once its run's suspended snapshot is saved,
   * then runs the suspend hooks and publishes `task.suspended`. Storing it any
   * earlier lets a crash or shutdown catch a task the run can't resume (#30226).
   * The run's lease and slot are released as soon as it is stored, before the
   * hooks: an answer can arrive while they run, and its resumed run takes them.
   */
  async #storeSuspension(
    workflow: { deleteWorkflowRunById(runId: string): Promise<void> },
    taskId: string,
    action: 'start' | 'restart' | 'resume',
    settled: { released: boolean },
  ): Promise<void> {
    // Kept until the task is stored: shutdown spares it until then.
    const suspendPayload = this.#suspendPayloads.get(taskId);
    const suspendRequest = this.#suspendRequests.get(taskId);
    const suspendedAt = new Date();
    let suspended = false;
    try {
      // Fenced on ownership: a superseded worker must not park a task another
      // worker is now running. Clearing the lease marks the task unowned while
      // it waits to be resumed.
      suspended = await (
        await this.getStorage()
      ).updateTask(
        taskId,
        { status: 'suspended', suspendPayload, suspendedAt, ownerId: undefined, leaseExpiresAt: undefined },
        { expectedStatus: 'running', expectedOwnerId: this.workerId },
      );
      // Released in the same tick the write lands, so a resume can't take them first.
      if (suspended) {
        this.#releaseRun(taskId);
        settled.released = true;
      }
    } catch (error) {
      // Like any write that fails as a run settles: fail the task rather than
      // leave it running with nothing left to finish it. Also fenced on
      // ownership, so a task another worker took over is left alone.
      await this.failUnsettledTask(taskId, action, error);
    }
    const storage = await this.getStorage();
    if (!suspended) {
      // A task that ended while suspending leaves a run nothing will resume.
      // One another worker took over keeps the stored run: it is now theirs.
      const current = await storage.getTask(taskId);
      if (!current || isTerminalStatus(current.status)) {
        this.#deleteSettledRun(workflow, taskId);
      }
      return;
    }
    void this.drainPending();
    // An answer can claim the task from here on. Announce this suspension only
    // while the task still holds it, so no stale question goes out.
    const stillSuspended = async () => {
      const current = await storage.getTask(taskId);
      return current?.status === 'suspended' && current.suspendedAt?.getTime() === suspendedAt.getTime()
        ? current
        : undefined;
    };
    const suspendedTask = await stillSuspended();
    if (!suspendedTask) return;
    try {
      // Suspend is non-terminal — DO NOT use `runLocalCompletionHooks` here.
      // It deregisters the task context, which the resumed run needs.
      await this.#queueExecutionHook(taskId, () => this.runLocalSuspendHooks(suspendedTask, suspendRequest)).ran;
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn(`background-task suspend hook failed for ${taskId}:`, error as any);
    }
    const announced = await stillSuspended();
    if (announced) await this.publishLifecycleEvent('task.suspended', announced);
  }

  /**
   * Settles a run that ended without suspending: fails the task if the run
   * left it unsettled, then deletes the stored run once the task has ended.
   */
  async #settleEndedRun(
    workflow: { deleteWorkflowRunById(runId: string): Promise<void> },
    taskId: string,
    action: 'start' | 'restart' | 'resume',
    result: Parameters<typeof workflowRunError>[0],
  ): Promise<void> {
    if (result.status !== 'success') await this.failUnsettledTask(taskId, action, workflowRunError(result));
    this.#deleteEndedRun(workflow, taskId);
  }

  /**
   * Deletes a run's stored state only once its task has ended or is gone. A
   * task that has not ended keeps it, even while this worker still holds it:
   * one left running for recovery can be restarted by another worker, whose
   * suspended snapshot a late delete from here would remove.
   */
  #deleteEndedRun(workflow: { deleteWorkflowRunById(runId: string): Promise<void> }, taskId: string): void {
    this.#trackSettlingRun(
      (async () => {
        const task = await (await this.getStorage()).getTask(taskId);
        if (!task || isTerminalStatus(task.status)) this.#deleteSettledRun(workflow, taskId);
      })(),
    );
  }

  #deleteSettledRun(workflow: { deleteWorkflowRunById(runId: string): Promise<void> }, taskId: string): void {
    this.#trackSettlingRun(
      workflow.deleteWorkflowRunById(taskId).catch(error => {
        this.#mastra?.getLogger?.()?.warn(`Failed to delete workflow run for background task ${taskId}:`, error);
      }),
    );
  }

  /**
   * Settles a task whose background-task workflow run ended in a non-success,
   * non-suspended state (or rejected). On the ordinary failure path
   * classify-outcome has already moved the task to `failed`, so the CAS below
   * is a no-op. It only takes effect when a step threw before persisting a
   * terminal status (e.g. the `completed` write failed), which would otherwise
   * leave the task `running` forever.
   */
  private async failUnsettledTask(taskId: string, action: 'start' | 'restart' | 'resume', err: unknown) {
    const errorInfo = toTaskError(err);
    try {
      const storage = await this.getStorage();
      const marked = await storage.updateTask(
        taskId,
        {
          status: 'failed',
          error: errorInfo,
          completedAt: new Date(),
          ownerId: undefined,
          leaseExpiresAt: undefined,
        },
        { expectedStatus: 'running', expectedOwnerId: this.workerId },
      );
      if (!marked) return;
      this.#mastra?.getLogger?.()?.error(`background-task workflow ${action} failed for ${taskId}:`, err);
      const failedTask = await storage.getTask(taskId);
      if (failedTask?.status === 'failed') {
        await this.runLocalCompletionHooks(failedTask, 'failed', { error: failedTask.error ?? errorInfo });
        await this.publishLifecycleEvent('task.failed', failedTask);
      }
    } catch (settleError) {
      this.#mastra
        ?.getLogger?.()
        ?.error(`background-task workflow ${action} failed for ${taskId} and the task could not be marked failed:`, {
          error: err,
          settleError,
        });
      this.deregisterTaskContext(taskId);
    }
  }

  /**
   * Run per-task hooks (onChunk, onResult, onComplete/onFailed) locally in the
   * worker path, before publishing the terminal lifecycle event. Ensures
   * memory / stream state is consistent by the time any pubsub subscriber is
   * notified. After running, the task context is deregistered so
   * `handleResult` (which also fires from pubsub) becomes a no-op for this
   * task in the same process.
   *
   * In distributed deployments where the worker runs in a different process
   * from the dispatcher, `this.taskContexts` won't contain an entry for
   * `task.id` — this method is a no-op there, and `handleResult` in the
   * dispatching process runs the hooks instead.
   */
  /**
   * Terminal-state hooks only. Called when a task reaches `'completed'` or
   * `'failed'`. Suspend is non-terminal — see `runLocalSuspendHooks` for that
   * path.
   *
   * @internal — also called by the workflow-engine step bodies in workflow.ts
   */
  async runLocalCompletionHooks(
    task: BackgroundTask,
    status: 'completed' | 'failed',
    extras: { result?: unknown; error?: { message: string; stack?: string } },
  ): Promise<void> {
    const ctx = this.taskContexts.get(task.id);
    if (!ctx) return;

    try {
      if (status === 'completed') {
        ctx.onChunk?.({
          type: 'background-task-completed',
          payload: {
            taskId: task.id,
            toolName: task.toolName,
            toolCallId: task.toolCallId,
            runId: task.runId,
            result: extras.result,
            completedAt: task.completedAt!,
            agentId: task.agentId,
          },
        });

        await ctx.onResult?.({
          runId: task.runId,
          taskId: task.id,
          toolCallId: task.toolCallId,
          toolName: task.toolName,
          agentId: task.agentId,
          threadId: task.threadId,
          resourceId: task.resourceId,
          result: extras.result,
          status: 'completed',
          completedAt: task.completedAt!,
          startedAt: task.startedAt!,
        });

        // Globals (this.config.onTaskComplete / onTaskFailed) fire from
        // handleResult via pubsub so they run once per subscribing process
        // — in distributed deployments that's the dispatching process, which
        // is where observers/metrics are typically wired.
        await ctx.onComplete?.(task);
      } else {
        ctx.onChunk?.({
          type: 'background-task-failed',
          payload: {
            taskId: task.id,
            toolName: task.toolName,
            toolCallId: task.toolCallId,
            runId: task.runId,
            error: extras.error ?? { message: 'Unknown error' },
            completedAt: task.completedAt!,
            agentId: task.agentId,
          },
        });

        await ctx.onResult?.({
          runId: task.runId,
          taskId: task.id,
          toolCallId: task.toolCallId,
          toolName: task.toolName,
          agentId: task.agentId,
          threadId: task.threadId,
          resourceId: task.resourceId,
          error: extras.error,
          status: 'failed',
          completedAt: task.completedAt!,
          startedAt: task.startedAt!,
        });

        // See comment above — globals are handled exclusively by
        // handleResult so they fire once per subscribing process.
        await ctx.onFailed?.(task);
      }
    } catch (hookError) {
      // Callers publish the terminal lifecycle event right after this; a
      // throwing per-task hook must not suppress it.
      this.#mastra?.getLogger?.()?.warn(`background-task ${status} hooks threw for ${task.id}:`, hookError);
    } finally {
      this.deregisterTaskContext(task.id);
    }
  }

  /**
   * Per-task suspend hooks. Fires `ctx.onExecution({ suspendedAt, suspendPayload, ... })`
   * so the message list / memory record the open suspension on the tool
   * call. Does NOT deregister the task context — resume needs the executor
   * closure intact.
   *
   * @internal — called by the workflow-engine step bodies in workflow.ts
   */
  async runLocalSuspendHooks(task: BackgroundTask, suspendRequest?: number): Promise<void> {
    const ctx = this.taskContexts.get(task.id);
    if (!ctx) return;
    await ctx.onExecution?.({
      runId: task.runId,
      taskId: task.id,
      toolCallId: task.toolCallId,
      toolName: task.toolName,
      agentId: task.agentId,
      threadId: task.threadId,
      resourceId: task.resourceId,
      startedAt: task.startedAt!,
      suspendedAt: task.suspendedAt,
      suspendPayload: task.suspendPayload,
      suspendRequest,
    });
  }

  /** @internal — also called by the workflow-engine step bodies in workflow.ts */
  async runLocalExecutionHook(task: BackgroundTask, ctx = this.taskContexts.get(task.id)): Promise<void> {
    if (!ctx) return;

    try {
      await ctx.onExecution?.({
        runId: task.runId,
        taskId: task.id,
        toolCallId: task.toolCallId,
        toolName: task.toolName,
        agentId: task.agentId,
        threadId: task.threadId,
        resourceId: task.resourceId,
        startedAt: task.startedAt!,
      });
    } catch {
      //fail silently
    }
  }

  /**
   * Runs a task's `onExecution` hook after the ones already queued for it. A
   * suspend hook records the open request after an await (an agent transforms
   * the payload first), so an answer or cancel arriving meanwhile clears it
   * only once it is written, instead of having it written back afterwards.
   * `queued` says whether the hook had to wait for an earlier one.
   */
  #queueExecutionHook(taskId: string, hook: () => Promise<void>): { ran: Promise<void>; queued: boolean } {
    const previous = this.#executionHooks.get(taskId);
    const ran = previous ? previous.then(hook) : hook();
    const tail = ran.catch(() => {});
    this.#executionHooks.set(taskId, tail);
    void tail.then(() => {
      if (this.#executionHooks.get(taskId) === tail) this.#executionHooks.delete(taskId);
    });
    return { ran, queued: previous !== undefined };
  }

  /**
   * Runs the execution hook that drops a task's open request, after any suspend
   * hook still recording it. It waits for that hook only through the queue:
   * an answer must not be held up by a suspend hook that never returns.
   */
  async #clearOpenRequest(task: BackgroundTask): Promise<void> {
    // Captured now: a cancel releases the context right after this call.
    const ctx = this.taskContexts.get(task.id);
    if (!ctx) return;
    const { ran, queued } = this.#queueExecutionHook(task.id, () => this.runLocalExecutionHook(task, ctx));
    if (!queued) await ran;
  }

  /**
   * Another process cancelled a task this one dispatched. Run its execution
   * hook, so the dispatcher drops an open request it recorded for the task,
   * and release the task's context. A cancel made here has already done both.
   */
  private async handleRemoteCancel(taskId: string): Promise<void> {
    if (!this.taskContexts.has(taskId)) return;
    const task = await (await this.getStorage()).getTask(taskId);
    if (task?.status !== 'cancelled') return;
    await this.#clearOpenRequest(task);
    this.deregisterTaskContext(taskId);
  }

  private async handleResult(event: Event): Promise<void> {
    const { taskId, toolName, toolCallId, threadId, resourceId, runId } = event.data;
    const storage = await this.getStorage();
    const task = await storage.getTask(taskId);

    if (!task?.completedAt) return;

    // Look up per-task hooks
    const ctx = this.taskContexts.get(taskId);

    try {
      if (event.type === 'task.completed') {
        ctx?.onChunk?.({
          type: 'background-task-completed',
          payload: {
            taskId,
            toolName,
            toolCallId,
            runId,
            result: event.data.result,
            completedAt: task.completedAt,
            agentId: task.agentId,
          },
        });

        await ctx?.onResult?.({
          runId,
          taskId,
          toolCallId,
          toolName,
          agentId: event.data.agentId,
          threadId,
          resourceId,
          result: event.data.result,
          status: 'completed',
          completedAt: task.completedAt,
          startedAt: task.startedAt!,
        });

        await Promise.all([
          ctx?.onComplete?.(task),
          (async () => {
            try {
              await this.config.onTaskComplete?.(task);
            } catch (error) {
              this.#mastra
                ?.getLogger?.()
                ?.warn(`background-task completion callback failed for ${taskId}:`, error as any);
            }
          })(),
        ]);
      }

      if (event.type === 'task.failed') {
        ctx?.onChunk?.({
          type: 'background-task-failed',
          payload: {
            taskId,
            toolName,
            toolCallId,
            runId,
            error: event.data.error,
            completedAt: task.completedAt,
            agentId: task.agentId,
          },
        });

        await ctx?.onResult?.({
          runId,
          taskId,
          toolCallId,
          toolName,
          agentId: event.data.agentId,
          threadId,
          resourceId,
          error: event.data.error,
          status: 'failed',
          completedAt: task.completedAt,
          startedAt: task.startedAt!,
        });

        await Promise.all([
          ctx?.onFailed?.(task),
          (async () => {
            try {
              await this.config.onTaskFailed?.(task);
            } catch (error) {
              this.#mastra?.getLogger?.()?.warn(`background-task failure callback failed for ${taskId}:`, error as any);
            }
          })(),
        ]);
      }
    } finally {
      // Clean up context after terminal result and admit the next task owned
      // by this manager. Portable tasks may have completed on another process,
      // so the result fan-out is the origin manager's queue-drain signal.
      this.deregisterTaskContext(taskId);
      void this.drainPending();
    }
  }

  private handleCancel(event: Event): void {
    const { taskId } = event.data;
    const controller = this.activeAbortControllers.get(taskId);
    if (controller) {
      controller.abort(new Error('Task cancelled'));
      this.activeAbortControllers.delete(taskId);
    }
    this.deregisterTaskContext(taskId);
  }

  /** @internal — also called by the workflow-engine step bodies in workflow.ts */
  async publishLifecycleEvent(
    type:
      | 'task.running'
      | 'task.completed'
      | 'task.failed'
      | 'task.cancelled'
      | 'task.output'
      | 'task.suspended'
      | 'task.resumed',
    task: BackgroundTaskEvent,
  ): Promise<void> {
    await this.pubsub.publish(TOPIC_RESULT, {
      type,
      data: {
        taskId: task.id,
        toolName: task.toolName,
        toolCallId: task.toolCallId,
        runId: task.runId,
        agentId: task.agentId,
        threadId: task.threadId,
        resourceId: task.resourceId,
        // Output events can fire once per chunk; subscribers never read `args`
        // from them, so don't repeat a possibly large input on each one.
        args: type === 'task.output' ? undefined : task.args,
        result: task.result,
        error: task.error,
        chunk: task.chunk,
        completedAt: task.completedAt,
        startedAt: task.startedAt,
        suspendPayload: task.suspendPayload,
        suspendedAt: task.suspendedAt,
      },
      runId: task.id,
    });
  }

  /**
   * Renew every lease this manager holds, at `leaseDurationMs / 3`. Called on
   * an interval so a live owner keeps proving liveness; a task whose renewal
   * fails has left `running` (completed/failed/suspended/cancelled) or been
   * reclaimed by another owner, so it is dropped from the tracking set.
   */
  async #renewOwnedLeases(): Promise<void> {
    if (this.ownedLeases.size === 0 && this.pinnedPendingLeases.size === 0) return;
    let storage;
    try {
      storage = await this.getStorage();
    } catch {
      // Storage unavailable mid-shutdown — leases expire on their own.
      return;
    }
    for (const taskId of [...this.ownedLeases]) {
      try {
        // Fenced on the owner so a worker whose lease already lapsed (and whose
        // task was reclaimed) cannot revive it.
        const renewed = await storage.updateTask(
          taskId,
          { leaseExpiresAt: new Date(Date.now() + this.config.leaseDurationMs) },
          { expectedStatus: 'running', expectedOwnerId: this.workerId },
        );
        if (!renewed) {
          this.ownedLeases.delete(taskId);
          await this.#abortSupersededRun(taskId);
        }
      } catch {
        // Transient storage error — keep the lease tracked and retry next tick.
      }
    }
    for (const taskId of [...this.pinnedPendingLeases]) {
      try {
        // A failed renewal means the row was claimed, cancelled, or recovered
        // by another worker after this lease lapsed — stop tracking it.
        const renewed = await storage.updateTask(
          taskId,
          { leaseExpiresAt: new Date(Date.now() + this.config.leaseDurationMs) },
          { expectedStatus: 'pending', expectedOwnerId: this.workerId },
        );
        if (!renewed) this.pinnedPendingLeases.delete(taskId);
      } catch {
        // Transient storage error — retry next tick.
      }
    }
  }

  /**
   * Called when a lease renewal loses its compare-and-set. Renewal normally
   * fails because this worker's own run finished (it completed, failed or
   * suspended), which needs no action. Three cases still have a local executor
   * to stop:
   * - The task was *cancelled*, possibly by another process whose `task.cancel`
   *   event never reached this one. The local run is aborted the same way a
   *   local `cancel()` aborts it, so it settles as cancelled.
   * - The task is *still running under a different owner*: another worker has
   *   taken it over. Its fenced terminal writes would be rejected anyway;
   *   aborting just stops the wasted run.
   * - The task *ended while this run was still going*: another worker failed
   *   it after this owner's lease lapsed (a takeover or stale recovery with no
   *   retries left), or completed it after taking it over. The run's result
   *   can no longer be saved, so it is stopped. This worker's own runs drop
   *   their controller before writing a terminal status, so a live controller
   *   here means the task was ended elsewhere.
   */
  async #abortSupersededRun(taskId: string): Promise<void> {
    try {
      const storage = await this.getStorage();
      const current = await storage.getTask(taskId);
      if (current?.status === 'cancelled') {
        const controller = this.activeAbortControllers.get(taskId);
        if (!controller) return;
        controller.abort(new Error('Task cancelled'));
        this.activeAbortControllers.delete(taskId);
        this.deregisterTaskContext(taskId);
        return;
      }
      const endedElsewhere =
        current?.status === 'failed' || current?.status === 'completed' || current?.status === 'timed_out';
      const runningElsewhere = current?.status === 'running' && !!current.ownerId && current.ownerId !== this.workerId;
      if (!endedElsewhere && !runningElsewhere) return;
      const controller = this.activeAbortControllers.get(taskId);
      if (!controller) return;
      controller.abort(new Error(TASK_OWNERSHIP_LOST_MESSAGE));
    } catch {
      // Storage unavailable — the run will be superseded on its next write.
    }
  }

  #startLeaseHeartbeat(): void {
    if (this.heartbeatInterval) return;
    const intervalMs = Math.max(this.#timingFloorMs, Math.floor(this.config.leaseDurationMs / 3));
    this.heartbeatInterval = setInterval(() => {
      void this.#renewOwnedLeases();
      // Storage-wide admission can be freed by another process, which never
      // triggers a local drain. Retry queued resumes on each tick.
      if (this.localPendingResumes.size > 0) void this.drainPending();
    }, intervalMs);
    // Never keep the process alive just to renew leases.
    this.heartbeatInterval.unref?.();
  }

  private reserveLocalSlot(task: Pick<BackgroundTask, 'id' | 'agentId'>): boolean {
    if (this.localReservations.has(task.id)) return true;
    if (this.localReservations.size >= this.config.globalConcurrency) return false;

    let agentRunning = 0;
    for (const agentId of this.localReservations.values()) {
      if (agentId === task.agentId) agentRunning++;
    }
    if (agentRunning >= this.#ownerLimit(task.agentId)) return false;

    this.localReservations.set(task.id, task.agentId);
    return true;
  }

  #ownerLimit(agentId: string): number {
    const overrides = this.config.perOwnerConcurrency;
    return overrides && Object.hasOwn(overrides, agentId) ? overrides[agentId]! : this.config.perAgentConcurrency;
  }

  private releaseLocalSlot(taskId: string): void {
    this.localReservations.delete(taskId);
  }

  private async checkConcurrency(agentId: string): Promise<boolean> {
    const storage = await this.getStorage();
    // Another worker may already have handled a resume this manager published.
    await this.#pruneInFlightResumes();
    let inFlightForAgent = 0;
    for (const entry of this.inFlightPortableResumes.values()) {
      if (entry.agentId === agentId) inFlightForAgent++;
    }
    const globalRunning = (await storage.getRunningCount()) + this.inFlightPortableResumes.size;
    if (globalRunning >= this.config.globalConcurrency) {
      return false;
    }

    const agentRunning = (await storage.getRunningCountByAgent(agentId)) + inFlightForAgent;
    if (agentRunning >= this.#ownerLimit(agentId)) {
      return false;
    }

    return true;
  }

  async #pruneInFlightResumes(): Promise<void> {
    if (this.inFlightPortableResumes.size === 0) return;
    const storage = await this.getStorage();
    const now = Date.now();
    for (const [taskId, entry] of [...this.inFlightPortableResumes]) {
      if (entry.until <= now) {
        this.inFlightPortableResumes.delete(taskId);
        continue;
      }
      // Once the row leaves this suspension, storage counts it (or it is done).
      const task = await storage.getTask(taskId);
      if (!task || task.status !== 'suspended' || suspensionToken(task) !== entry.suspendedAt) {
        this.inFlightPortableResumes.delete(taskId);
      }
    }
  }

  private async drainPending(): Promise<void> {
    if (this.drainingPending || this.shuttingDown) return;
    this.drainingPending = true;

    try {
      const storage = await this.getStorage();
      // Queued resumes go first: they continue work that already started.
      for (const [taskId, entry] of [...this.localPendingResumes]) {
        const task = await storage.getTask(taskId);
        // Drop the entry if the task left the suspension it was queued for —
        // including being resumed elsewhere and suspending again.
        if (!task || task.status !== 'suspended' || suspensionToken(task) !== entry.suspendedAt) {
          this.localPendingResumes.delete(taskId);
          continue;
        }

        const isProcessAffine = this.taskContexts.has(taskId);
        const canRun = isProcessAffine ? this.reserveLocalSlot(task) : await this.checkConcurrency(task.agentId);
        if (!canRun) continue;
        if (this.shuttingDown) return;

        this.localPendingResumes.delete(taskId);
        try {
          await this.#publishResume(task, entry.resumeData, isProcessAffine);
        } catch (error) {
          this.localPendingResumes.set(taskId, entry);
          this.#mastra?.getLogger?.()?.warn(`background-task resume failed while draining ${taskId}:`, error as any);
          return;
        }
      }

      for (const taskId of [...this.localPendingTaskIds]) {
        const task = await storage.getTask(taskId);
        if (!task || task.status !== 'pending') {
          this.localPendingTaskIds.delete(taskId);
          continue;
        }

        const isProcessAffine = this.taskContexts.has(taskId);
        const canRun = isProcessAffine ? this.reserveLocalSlot(task) : await this.checkConcurrency(task.agentId);
        if (!canRun) continue;

        this.localPendingTaskIds.delete(taskId);
        try {
          await this.dispatch(task);
        } catch (error) {
          if (isProcessAffine) this.releaseLocalSlot(taskId);
          this.localPendingTaskIds.add(taskId);
          this.#mastra?.getLogger?.()?.warn(`background-task dispatch failed while draining ${taskId}:`, error as any);
          return;
        }
      }
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn('background-task queue drain failed:', error as any);
    } finally {
      this.drainingPending = false;
    }
  }

  /**
   * Recovers tasks left in 'running' or 'pending' state from a previous process.
   *
   * Running tasks are only reclaimed once their owner's hold lapsed (see
   * `#takeoverAt`), so one whose owner died moments before this scan is still
   * protected. When that happens the scan reschedules itself for the moment the
   * earliest such row can be taken over — see `#scheduleStaleRecovery`.
   */
  private async recoverStaleTasks(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      const storage = await this.getStorage();
      const now = Date.now();
      const { tasks: staleTasks } = await storage.listTasks({ status: 'running' });
      let nextSweepAt: number | undefined;
      for (const task of staleTasks) {
        const takeoverAt = this.#takeoverAt(task);
        if (takeoverAt !== undefined && takeoverAt > now) {
          nextSweepAt = nextSweepAt === undefined ? takeoverAt : Math.min(nextSweepAt, takeoverAt);
          continue;
        }
        // Re-pended rows are dispatched by the pending pass below.
        await this.#reclaimLapsedRunning(storage, task);
      }

      const { tasks: pendingTasks } = await storage.listTasks({
        status: 'pending',
        orderBy: 'createdAt',
        orderDirection: 'asc',
      });
      for (const task of pendingTasks) {
        if (task.ownerId) {
          const takeoverAt = this.#takeoverAt(task);
          if (takeoverAt !== undefined && takeoverAt > now) {
            nextSweepAt = nextSweepAt === undefined ? takeoverAt : Math.min(nextSweepAt, takeoverAt);
          }
          if (await this.#recoverLapsedPinWhenFree(storage, task, now)) await this.#dispatchRecoveredPin(task);
          continue;
        }
        if (await this.checkConcurrency(task.agentId)) {
          await this.dispatch(task);
        }
      }

      this.#scheduleStaleRecovery(nextSweepAt);
    } catch (error) {
      const logger = this.#mastra?.getLogger();
      if (logger) {
        logger.error('Failed to recover stale background tasks', error);
      }
    }
  }

  /**
   * Reclaims a `running` row whose lease lapsed: re-pends it, or fails it once
   * its attempt is out of deliveries. Returns `true` when the row was re-pended and should
   * be dispatched; `false` when it was failed or another worker got to it first.
   */
  async #reclaimLapsedRunning(
    storage: Awaited<ReturnType<BackgroundTaskManager['getStorage']>>,
    task: BackgroundTask,
  ): Promise<boolean> {
    // Fence the reclaim on the owner/lease we observed. If another worker
    // reclaimed this task between the list and now, the compare-and-set
    // fails and we leave it to them instead of clobbering their run.
    const fence = {
      expectedStatus: 'running' as const,
      expectedOwnerId: task.ownerId ?? null,
      expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
    };
    if (await this.#recoverSavedSuspension(storage, task, fence)) return false;
    // A lease that lapsed with its owner still set means the worker died
    // mid-run, possibly because of this task, so re-pending it spends a
    // delivery like a lapsed pin in `#recoverLapsedPin`; otherwise a task that
    // kills its worker is re-run by every process that starts. A graceful
    // shutdown clears the owner to hand the task back, and that costs
    // nothing.
    const handedBack = !task.ownerId;
    const lostDelivery = handedBack ? {} : this.#spendLostDelivery(task);
    if (lostDelivery) {
      // `startedAt` is kept: it names the task's last attempt, and the next
      // claim must name a later one so recovery never takes a suspension that
      // attempt's run saved for the new attempt's (see `#recoverSavedSuspension`).
      const requeued = await storage.updateTask(
        task.id,
        {
          status: 'pending',
          ...lostDelivery,
          ownerId: undefined,
          leaseExpiresAt: undefined,
        },
        fence,
      );
      return Boolean(requeued);
    }
    await this.#failTerminated(storage, task.id, fence);
    return false;
  }

  /**
   * A worker can die after its run saved the suspended snapshot but before it
   * stored the task as `suspended` (see `#storeSuspension`). That run can still
   * be resumed, so the suspension it saved is stored instead of failing the
   * task or running its tool from the start again. Only a suspension saved by
   * the attempt the task still names (its owner and `startedAt`) is restored.
   * A resume names a new attempt, and the run saves nothing more until it
   * suspends again or ends, so a stored suspension from another attempt was
   * answered by one that died running the answer. That attempt took the answer
   * with it, so the task fails rather than run its tool from the start and ask
   * the same question again. Returns whether the task was handled here
   * (including by another worker winning the fence).
   */
  async #recoverSavedSuspension(
    storage: Awaited<ReturnType<BackgroundTaskManager['getStorage']>>,
    task: BackgroundTask,
    fence: { expectedStatus: 'running'; expectedOwnerId: string | null; expectedLeaseExpiresAt: Date | null },
  ): Promise<boolean> {
    if (!this.#mastra?.__hasInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID)) return false;
    const workflow = this.#mastra.__getInternalWorkflow(BACKGROUND_TASK_WORKFLOW_ID);
    const run = await workflow.getWorkflowRunById(task.id, { fields: ['steps'] });
    if (!run || run.isFromInMemory || run.status !== 'suspended') return false;
    const step = run.steps?.[RUN_ATTEMPT_STEP_PATH];
    if (!step || Array.isArray(step) || step.status !== 'suspended' || step.suspendedAt === undefined) return false;
    const attempt = suspendedAttempt(step.suspendPayload);
    if (!attempt) return false;
    if (attempt.ownerId !== task.ownerId || attempt.startedAt !== task.startedAt?.getTime()) {
      await this.#failTerminated(storage, task.id, fence);
      return true;
    }

    const stored = await storage.updateTask(
      task.id,
      {
        status: 'suspended',
        suspendPayload: toolSuspendPayload(step.suspendPayload),
        suspendedAt: new Date(step.suspendedAt),
        ownerId: undefined,
        leaseExpiresAt: undefined,
      },
      fence,
    );
    if (stored) {
      const suspended = await storage.getTask(task.id);
      if (suspended?.status === 'suspended') await this.publishLifecycleEvent('task.suspended', suspended);
    }
    return true;
  }

  /**
   * Fails a task whose worker is gone and reports it with `task.failed`, so
   * `onTaskFailed` and stream subscribers hear about it like any other failure.
   * Only the caller whose fenced write lands publishes, so peers racing on the
   * same row stay quiet. A failed publish is logged, not thrown, so a sweep
   * still reaches the rows after this one. Returns whether the write landed.
   * Pass `runLocalHooks` when this process may still hold the task's per-task
   * hooks, so they run, isolated, before the event, as for any other failure.
   */
  async #failTerminated(
    storage: Awaited<ReturnType<BackgroundTaskManager['getStorage']>>,
    taskId: string,
    fence: UpdateBackgroundTaskOptions,
    { runLocalHooks = false }: { runLocalHooks?: boolean } = {},
  ): Promise<boolean> {
    const failed = await storage.updateTask(
      taskId,
      {
        status: 'failed',
        error: { message: WORKER_TERMINATED_MESSAGE },
        completedAt: new Date(),
        ownerId: undefined,
        leaseExpiresAt: undefined,
      },
      fence,
    );
    if (!failed) return false;
    try {
      const failedTask = await storage.getTask(taskId);
      if (failedTask?.status === 'failed') {
        if (runLocalHooks) await this.runLocalCompletionHooks(failedTask, 'failed', { error: failedTask.error });
        await this.publishLifecycleEvent('task.failed', failedTask);
      }
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn(`Failed to report background task ${taskId} as failed:`, error as any);
    }
    return true;
  }

  /**
   * The delivery a takeover of `task` runs as, or `undefined` once the current
   * attempt has used all its deliveries. Rows written before deliveries were
   * counted have no `maxDeliveryAttempts` and keep the budget they were written
   * under, where every lost attempt spent a retry (see
   * {@link #spendLostDelivery}): a `maxRetries: 0` row in flight during an
   * upgrade still never runs twice, and crashes and tool errors together still
   * run it at most `maxRetries + 1` times.
   */
  #nextDelivery(task: BackgroundTask): number | undefined {
    if (task.maxDeliveryAttempts === undefined) {
      return task.retryCount < task.maxRetries ? task.retryCount + 2 : undefined;
    }
    const next = (task.deliveryAttempts ?? 1) + 1;
    return next > task.maxDeliveryAttempts ? undefined : next;
  }

  /** The update that spends a lost delivery of `task`, or `undefined` once it has none left. */
  #spendLostDelivery(task: BackgroundTask): { deliveryAttempts: number } | { retryCount: number } | undefined {
    const next = this.#nextDelivery(task);
    if (next === undefined) return undefined;
    return task.maxDeliveryAttempts === undefined ? { retryCount: task.retryCount + 1 } : { deliveryAttempts: next };
  }

  /**
   * When another worker may take `task` over from an owner that stopped
   * renewing its lease, or `undefined` for a row no worker holds. A live lease
   * proves the owner is alive. Past it, a row that will run again waits another
   * 1s, 2s, 4s… up to 30s per delivery it already lost, so a task that kills
   * its worker doesn't take the next ones down back to back. A row out of
   * deliveries is only failed, so it doesn't wait.
   */
  #takeoverAt(task: BackgroundTask): number | undefined {
    if (!task.ownerId || !task.leaseExpiresAt) return undefined;
    const lapsedAt = task.leaseExpiresAt.getTime();
    const next = this.#nextDelivery(task);
    if (next === undefined) return lapsedAt;
    // The timing floor is 1s outside tests.
    return lapsedAt + Math.min(this.#timingFloorMs * 2 ** (next - 2), this.#timingFloorMs * 30);
  }

  /** Whether `task` is still its owner's at `now`, see {@link #takeoverAt}. */
  #isHeld(task: BackgroundTask, now: number): boolean {
    const takeoverAt = this.#takeoverAt(task);
    return takeoverAt !== undefined && takeoverAt > now;
  }

  /**
   * Accounts for a `pinToWorker` row whose owner stopped renewing its lease.
   * A pin means work for the row was in flight on its owner, so a lapsed pin
   * is a lost delivery, handled like a `running` row whose lease lapsed: it
   * spends a delivery and is unpinned, or it fails. Returns `true` when the row
   * was unpinned and should be dispatched; `false` when the lease is still
   * live, the row was failed, or another worker got to it first.
   */
  async #recoverLapsedPin(
    storage: Awaited<ReturnType<BackgroundTaskManager['getStorage']>>,
    task: BackgroundTask,
    now: number,
  ): Promise<boolean> {
    if (this.#isHeld(task, now)) return false;
    const fence = {
      expectedStatus: 'pending' as const,
      expectedOwnerId: task.ownerId ?? null,
      expectedLeaseExpiresAt: task.leaseExpiresAt ?? null,
    };
    const lostDelivery = this.#spendLostDelivery(task);
    const retry = lostDelivery !== undefined;
    const recovered = retry
      ? await storage.updateTask(task.id, { ...lostDelivery, ownerId: undefined, leaseExpiresAt: undefined }, fence)
      : await this.#failTerminated(storage, task.id, fence);
    if (recovered) {
      // The lapse only proves the owner stopped renewing. Its adopted work may
      // still be running, which is why pinned work must be idempotent.
      this.#mastra
        ?.getLogger()
        ?.warn(
          `Background task ${task.id} lost its pin: worker ${task.ownerId} stopped renewing its lease. ${
            retry ? 'Retrying it on another worker.' : 'Marking it failed.'
          }`,
        );
    }
    return retry && recovered;
  }

  /**
   * {@link #recoverLapsedPin}, but a row that would be retried is only unpinned
   * while a slot is free: an unpinned pending row is no longer seen by the pin
   * sweep, so unpinning it without dispatching would spend the delivery and
   * leave it waiting for a restart. Without a slot the pin stays lapsed and a
   * later sweep tries again. A row out of deliveries is failed either way.
   */
  async #recoverLapsedPinWhenFree(
    storage: Awaited<ReturnType<BackgroundTaskManager['getStorage']>>,
    task: BackgroundTask,
    now: number,
  ): Promise<boolean> {
    const lapsed = !this.#isHeld(task, now);
    if (lapsed && this.#nextDelivery(task) !== undefined && !(await this.checkConcurrency(task.agentId))) return false;
    return this.#recoverLapsedPin(storage, task, now);
  }

  /**
   * Dispatches a row just unpinned by {@link #recoverLapsedPin}. The row is now
   * unowned, so the pin sweep no longer sees it: if publishing fails, queue it
   * locally so `drainPending()` (also run by every pin sweep) retries it.
   */
  async #dispatchRecoveredPin(task: BackgroundTask): Promise<void> {
    try {
      await this.dispatch(task);
    } catch (error) {
      this.localPendingTaskIds.add(task.id);
      this.#mastra
        ?.getLogger?.()
        ?.warn(`background-task dispatch failed after recovering pin ${task.id}:`, error as any);
    }
  }

  /**
   * Periodically recovers `running` rows and `pinToWorker` rows whose owner
   * stopped renewing its lease. The startup scan only sees rows that existed
   * when this worker started, so without this a task whose worker died later
   * would wait for a restart. Unpinned pending rows are left alone: they are
   * dispatched by their own worker and by startup recovery, as before.
   */
  async #sweepLapsedPins(): Promise<void> {
    if (this.shuttingDown || this.sweepingPins) return;
    this.sweepingPins = true;
    try {
      const storage = await this.getStorage();
      const now = Date.now();
      // One page per tick. `globalConcurrency` caps how many tasks run at once, so a
      // page that large normally holds every running row and a lapsed one is found
      // on the next tick; rows past it (peers with a higher limit) wait for later pages.
      const runningPageSize = Math.min(
        Math.max(PIN_SWEEP_PAGE_SIZE, this.config.globalConcurrency),
        RUNNING_SWEEP_MAX_PAGE_SIZE,
      );
      const { tasks: running, total: runningTotal } = await storage.listTasks({
        status: 'running',
        orderBy: 'createdAt',
        orderDirection: 'asc',
        page: this.runningSweepPage,
        perPage: runningPageSize,
      });
      // Move on only when rows exist past this page, so a full last page doesn't make the next tick read nothing.
      this.runningSweepPage =
        (this.runningSweepPage + 1) * runningPageSize < runningTotal ? this.runningSweepPage + 1 : 0;
      for (const task of running) {
        if (this.shuttingDown) return;
        if (this.#isHeld(task, now)) continue;
        // Queue it rather than dispatching now: the dead row counted against
        // concurrency until it was re-pended, and the drain re-checks the limit.
        if (await this.#reclaimLapsedRunning(storage, task)) this.localPendingTaskIds.add(task.id);
      }
      // Dispatches reclaimed rows, and recovered pins whose dispatch failed on an earlier tick.
      if (this.localPendingTaskIds.size > 0) await this.drainPending();
      // One page per tick, so a long queue doesn't make every worker read every pending row each lease.
      const { tasks } = await storage.listTasks({
        status: 'pending',
        orderBy: 'createdAt',
        orderDirection: 'asc',
        page: this.pinSweepPage,
        perPage: PIN_SWEEP_PAGE_SIZE,
      });
      this.pinSweepPage = tasks.length < PIN_SWEEP_PAGE_SIZE ? 0 : this.pinSweepPage + 1;
      for (const task of tasks) {
        if (!task.ownerId || this.shuttingDown) continue;
        if (await this.#recoverLapsedPinWhenFree(storage, task, now)) await this.#dispatchRecoveredPin(task);
      }
    } catch (error) {
      this.#mastra?.getLogger()?.error('Failed to recover lapsed pinned background tasks', error);
    } finally {
      this.sweepingPins = false;
    }
  }

  #startPinSweep(): void {
    if (this.shuttingDown || this.pinSweepInterval) return;
    this.pinSweepInterval = setInterval(() => void this.#sweepLapsedPins(), this.config.leaseDurationMs);
    // Never keep the process alive just to sweep for lapsed pins.
    this.pinSweepInterval.unref?.();
  }

  /**
   * Re-runs the stale-task scan once the earliest held row can be taken over.
   * Rescheduling is harmless while an owner stays alive: its heartbeat keeps
   * pushing the expiry out, so each pass simply schedules the next one.
   */
  #scheduleStaleRecovery(nextSweepAt: number | undefined): void {
    if (this.staleRecoveryTimeout) {
      clearTimeout(this.staleRecoveryTimeout);
      this.staleRecoveryTimeout = undefined;
    }
    if (nextSweepAt === undefined || this.shuttingDown) return;

    // Wait just past the lease expiry (clocks drift between workers), but bound
    // the delay so a stray far-future lease cannot park recovery indefinitely.
    const floor = this.#timingFloorMs;
    const delay = Math.min(
      Math.max(nextSweepAt - Date.now() + floor, floor),
      Math.max(this.config.leaseDurationMs, floor),
    );
    this.staleRecoveryTimeout = setTimeout(() => {
      this.staleRecoveryTimeout = undefined;
      void this.recoverStaleTasks();
    }, delay);
    // Never keep the process alive just to sweep for stale tasks.
    this.staleRecoveryTimeout.unref?.();
  }
}

function suspensionToken(task: BackgroundTask): number | null {
  return task.suspendedAt?.getTime() ?? null;
}
