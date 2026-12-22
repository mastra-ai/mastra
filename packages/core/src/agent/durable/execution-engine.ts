import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCategory, ErrorDomain, MastraError, getErrorFromUnknown } from '../../error';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { MastraMemory } from '../../memory/memory';
import type { ObservabilityContext } from '../../observability';
import type { RequestContext } from '../../request-context';
import type { MemoryStorage, WorkflowsStorage } from '../../storage';
import { hasInMemoryBacking, sameInMemoryBacking } from '../../storage/domains/inmemory-backing';
import type { RunFence } from '../../storage/run-fencing';
import { isUndispatched } from '../../workflows/evented/helpers';
import { warnProcessLocalServerCache, warnUnsupportedEventedSetup } from '../../workflows/evented/setup-warning';
import type { ShouldPersistSnapshotFn, WorkflowRunState, WorkflowRunStatus } from '../../workflows/types';
import { AgentExecutionEngine } from '../execution-engine';
import type { AgentRunLog, AgentRunOwner, SuspendedRequestContextLookup } from '../execution-engine';
import type { DurableRunScopeGrant } from '../scopes';
import { intersectDurableRunScopeGrants } from '../scopes';
import { memoryStorageOf, pendingSignalsStoreOf } from '../stored-signals';
import type { AgentRunRecord } from '../streams/run-records';
import { durableReplayOwnerKey, readAgentRunRecord, readDurableReplayOwner } from '../streams/run-records';
import { AgentThreadLeaseConflictError, agentThreadStreamRuntime } from '../thread-stream-runtime';
import type { AgentThreadIdentityOptions } from '../types';
import {
  AGENT_STREAM_TOPIC,
  AgentStreamEventTypes,
  DURABLE_STOP_WHEN_ERROR_ID,
  DurableStepIds,
  RECOVER_ALREADY_IN_PROGRESS_ERROR_ID,
  RECOVER_CHECKPOINT_NOT_AVAILABLE_ERROR_ID,
  RECOVER_RUN_NOT_ACTIVE_ERROR_ID,
  RECOVER_RUN_SUSPENDED_ERROR_ID,
  RECOVER_SNAPSHOT_NOT_FOUND_ERROR_ID,
  markErrorForStreamRejection,
  RECOVER_SHUTDOWN_ERROR_ID,
} from './constants';
import type { UntrackedRunLiveness } from './execution-fence';
import {
  DurableExecutionFenceError,
  EXECUTION_ABANDONED_ERROR_ID,
  EXECUTION_LEASE_TTL_MS,
  EXECUTION_UNVERIFIED_ERROR_ID,
  ExecutionFence,
  fencePubSub,
  getExecutionClaim,
  readRunGeneration,
  resolveLeaseProvider,
  supportsRunFencing,
  RECOVER_RUN_ACTIVE_LOCALLY_ERROR_ID,
  setExecutionClaim,
} from './execution-fence';
import { withExecutionStreamProducer } from './execution-stream-publisher';
import { currentRunFenceScope } from './run-fence-scope';
import type { ExtendedRunRegistry } from './run-registry';
import { getRunRegistryEntry, isRunRegisteredOnBus } from './run-registry';
import { openStepsOfCrashedSegment } from './segment-spans';
import { CONSUMED_SIGNAL_IDS_KEY, closeStoredSignalRun, readConsumedSignalIds } from './stored-signal-drain';
import { createSupersededEventFilter, newestLogIndex } from './stream-adapter';
import { admissionStoreOf, endedRunStatus } from './thread-admission';
import type { SignalRunAdmissionStore, StoredStartInput } from './thread-admission';
import type {
  DurableAgentActiveRun,
  DurableAgentListActiveRunsOptions,
  DurableAgentListActiveRunsResult,
  AgentStreamEvent,
  DurableAgenticWorkflowInput,
  DurableToolCallInput,
} from './types';
import { readRunThread } from './utils/run-thread';
import {
  createDurableAgenticWorkflow,
  defaultShouldPersistSnapshot,
} from './workflows/create-durable-agentic-workflow';
import { MAP_FINAL_OUTPUT_STEP_ID } from './workflows/durable-loop-builder';
import { readAccumulatedSteps } from './workflows/shared/accumulated-steps';
import { latestMessageListState } from './workflows/shared/message-list-state';

export type DurableWorkflow = ReturnType<typeof createDurableAgenticWorkflow>;
type DurableRun = Awaited<ReturnType<DurableWorkflow['createRun']>>;
export type ExecutionCompletion = { result: Awaited<ReturnType<DurableRun['start']>> } | { error: unknown };
export type ExecutionOutcome =
  | {
      owner: 'agent';
      status?: string;
      error?: Error;
      /** The run's workflow state when it ended. */
      state?: unknown;
    }
  | { owner: 'workers'; error?: Error };

/** What an engine needs to set up a run segment it is about to start. */
export interface ExecutionStart {
  runId: string;
  pubsub: PubSub | undefined;
  executionFence: ExecutionFence | undefined;
  requestContext: RequestContext | undefined;
  threadId: string | undefined;
  resourceId: string | undefined;
  sharedExecution: boolean;
  /** The run takes no thread lease; see `RunRegistryEntry.threadAdmitted`. */
  threadAdmitted?: boolean;
}

/**
 * Runs a terminal run-stream publish that happens outside the run's steps, given the event it publishes. The agent
 * passes one so a produced thread stream gets the event's parts before it and the stream's end after it.
 */
export type TerminalPublishWrapper = (
  publish: () => Promise<void>,
  event: { type: string; runId: string; data: unknown },
) => Promise<void>;

/**
 * What the storages say about admission: the store that admits, and whether it does so only within this process
 * (`inProcess`), which then also needs every bus of the agent to stay in the process.
 */
type StorageAdmission = { store: SignalRunAdmissionStore; inProcess: boolean };

/**
 * Answers of the storages for `threadAdmissionStore` by the storages they were read from: Mastra's storage, then the
 * memory's. `null` admits nothing; a promise is a resolution in flight, dropped if it rejects. The buses are not
 * kept: an agent's pubsub can be set after registration, so they are read at every call.
 */
const admissionAnswers = new WeakMap<
  object,
  WeakMap<object, StorageAdmission | null | Promise<StorageAdmission | null>>
>();

/**
 * A start, resume or recovery that makes its run the thread's signal run before input processors read history (start)
 * or an approval is consumed (resume); see `DefaultAgentExecutionEngine.#admitThreadRun`.
 */
interface ThreadAdmission {
  store: SignalRunAdmissionStore;
  threadId: string;
  resourceId: string;
  fence: RunFence;
  /** The thread's existing wait for a run that holds it, until that run ends or parks. `live`: its claim was live. */
  waitForHolder: (runId: string, live: boolean) => Promise<unknown>;
  /**
   * The existing nonforced recovery of a crashed run of agent `agentId`, for a `recover` verdict. Settles when that
   * attempt is over, `false` when this process can't recover the run. A recovery's own admission refuses before it
   * judges a holder, so it never starts another.
   */
  recoverHolder: (runId: string, agentId: string) => Promise<boolean>;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  /** `recovery`: one attempt, no wait and no retirement (a recovery of a run that already held the thread). */
  mode?: 'start' | 'resume' | 'recovery';
  storedInput?: StoredStartInput;
}

/** What a start, resume or recovery passes to its engine's thread admission; see `threadAdmission`. */
export interface ThreadAdmissionRun {
  executionFence: ExecutionFence;
  /** Reads `threadAdmissionStore` for the run's memory. */
  admissionStore: () => SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>;
  /** The thread's existing wait for a run that holds it, until that run ends or parks. `live`: its claim was live. */
  waitForHolder: (thread: { threadId: string; resourceId: string }, runId: string, live: boolean) => Promise<unknown>;
  /** The existing nonforced recovery of a crashed run of agent `agentId`; `false` when it can't be recovered here. */
  recoverHolder: (runId: string, agentId: string) => Promise<boolean>;
  abortSignal?: AbortSignal;
  logger?: IMastraLogger;
  storedInput?: StoredStartInput;
}

/** Admits a run to `thread`; see `DefaultAgentExecutionEngine.#admitThreadRun`. */
export type ThreadAdmitter = (thread: { threadId: string; resourceId: string }) => Promise<void>;

type HolderVerdict =
  | { kind: 'wait' }
  | { kind: 'recover'; agentId: string }
  | {
      kind: 'retire';
      reason: 'abandoned-before-checkpoint' | 'parked' | 'stopped-unrecovered' | 'ended';
      snapshot: WorkflowRunState | null;
      generation: number;
    };

// Captured at load, outside any caller's run, span or delivery scope: a recovery started on contact belongs to the
// crashed run, not to the contender that found it.
const runOutsideCallerContext = AsyncLocalStorage.snapshot();

/** One admission attempt. Refuses the run for good when the stored message it starts with no longer waits. */
async function tryAdmit(admission: ThreadAdmission, predecessor?: { fence: RunFence; consumedIds: string[] }) {
  const { store, threadId, resourceId, fence, mode, storedInput } = admission;
  const result = await store.tryAdmitSignalRun({
    threadId,
    resourceId,
    fence,
    ...(predecessor ? { predecessor } : {}),
    ...(mode === 'resume' ? { resume: true } : {}),
    ...(storedInput ? { inputIds: [storedInput.signal.id] } : {}),
  });
  if (storedInput && !result.acquired && result.inputGone) {
    storedInput.gone = true;
    throw admissionRefusal(admission, result.holder ?? 'no run', 'input-gone');
  }
  return result;
}

function admissionRefusal(admission: ThreadAdmission, holder: string, reason: string): Error {
  admission.logger?.debug?.('Thread admission refused', { threadId: admission.threadId, holder, reason });
  if (admission.mode === 'recovery') {
    return new MastraError({
      id: RECOVER_RUN_NOT_ACTIVE_ERROR_ID,
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `Run ${admission.fence.runId} was not recovered: run ${holder} holds thread ${admission.threadId}`,
    });
  }
  return new AgentThreadLeaseConflictError(admission.fence.runId, holder);
}

/** `waiting`, ended early with the abort's reason when `signal` aborts. */
function untilAborted<T>(waiting: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return waiting;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    waiting.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Recoveries in progress in this process, keyed by agent and run. */
const localRecoveryClaims = new Map<string, string>();

const unfencedStoresWarned = new WeakSet<WorkflowsStorage | MemoryStorage>();

// Bound hydrated snapshots independently of the caller's filtered result page (#21501).
const ACTIVE_RUNS_STORAGE_BATCH_SIZE = 100;

/**
 * Whether a run's snapshot counts as active for recovery: `running`, or `pending` and marked `startRequested`. A start
 * writes its run `pending` with that mark until a worker takes it; a run created and never started has none.
 */
function isActiveSnapshot(snapshot: WorkflowRunState | null | undefined): boolean {
  return snapshot?.status === 'running' || (snapshot?.status === 'pending' && snapshot.startRequested === true);
}

/** The run id of a loop's last iteration: evented iterations have their own, which the loop records. */
function lastIterationRunId(loop: WorkflowRunState, runId: string): string {
  const nestedRunId = loop.context?.[DurableStepIds.AGENTIC_EXECUTION]?.metadata?.nestedRunId;
  return typeof nestedRunId === 'string' ? nestedRunId : runId;
}

export interface DurableWorkflowOptions {
  maxSteps?: number;
  /** The agent's configured storage version. Undefined takes the engine's default. */
  storageVersion?: 1 | 2;
  shouldPersistSnapshot?: ShouldPersistSnapshotFn;
  logger: IMastraLogger;
  guardrailLogger?: IMastraLogger;
}

/** Agent default options an engine inherited from Mastra may not carry. */
export interface InheritedExecutionOptions {
  eagerToolExecution?: boolean;
  stopWhen?: unknown;
}

const WORKFLOW_INPUT_ERROR_IDS = {
  resume: {
    invalidSnapshot: 'DURABLE_AGENT_RESUME_INVALID_SNAPSHOT',
    agentMismatch: 'DURABLE_AGENT_RESUME_AGENT_MISMATCH',
  },
  recover: {
    invalidSnapshot: 'DURABLE_AGENT_RECOVER_INVALID_SNAPSHOT',
    agentMismatch: 'DURABLE_AGENT_RECOVER_AGENT_MISMATCH',
  },
} as const;

export class DefaultAgentExecutionEngine extends AgentExecutionEngine {
  #workflow: DurableWorkflow | null = null;
  #warnedPersistencePolicy = false;

  /**
   * Warnings for default options this engine cannot honor when the agent inherits it from
   * Mastra. Static, so checking never builds an engine or freezes the execution policy.
   */
  static inheritedOptionWarnings(options: InheritedExecutionOptions): { kind: string; message: string }[] {
    return options.eagerToolExecution === true
      ? [{ kind: 'eager', message: 'Mastra-inherited execution engine policy does not support eagerToolExecution.' }]
      : [];
  }

  get durable(): true {
    return true;
  }

  /** Storage version of new runs when the agent doesn't set `storageVersion`. */
  readonly defaultStorageVersion: 1 | 2 = 1;

  /** Default-engine runs publish from the process that executes them. */
  usesSharedRunLog(_logger: IMastraLogger): boolean {
    return false;
  }

  /** Evented runs execute on workers, which may live in another process. */
  get abortsRemoteExecutors(): true {
    return true;
  }

  abortLocalExecution(runId: string, registry: ExtendedRunRegistry | undefined, mastra: Mastra | undefined): boolean {
    const controller = (registry?.get(runId) ?? getRunRegistryEntry(runId, mastra))?.abortController;
    if (controller && !controller.signal.aborted) controller.abort(new Error('Aborted'));
    return !!controller;
  }

  /** The default engine runs steps under the caller's controller, so aborting it stops them. */
  confirmsLocalAbort(_logger: IMastraLogger): boolean {
    return true;
  }

  /** Runs are tracked by the run registry until auto-cleanup clears their replay history. */
  getRunOwner(runId: string, registry: ExtendedRunRegistry | undefined): AgentRunOwner | undefined {
    if (!registry?.has(runId)) return undefined;
    return { ...registry.getMemoryInfo(runId) };
  }

  /** The local owner, else the shared record, including legacy records without stream status. */
  async getReplayOwner(
    agentId: string,
    runId: string,
    localOwner: AgentRunOwner | undefined,
    { bus, usesSharedRunLog }: AgentRunLog,
  ): Promise<AgentRunOwner | undefined> {
    if (localOwner) return localOwner;
    if (!bus) return undefined;
    const shared = await readDurableReplayOwner(bus.getRunRecordCache(usesSharedRunLog), agentId, runId);
    if (!shared) return undefined;
    return { resourceId: shared.resourceId, threadId: shared.threadId };
  }

  async getRunRecord(
    agentId: string,
    runId: string,
    { bus, usesSharedRunLog }: AgentRunLog,
  ): Promise<AgentRunRecord | undefined> {
    if (!bus) return undefined;
    return readAgentRunRecord(
      bus.getRunRecordCache(usesSharedRunLog),
      agentId,
      runId,
      durableReplayOwnerKey(agentId, runId),
    );
  }

  get workflow(): DurableWorkflow | null {
    return this.#workflow;
  }

  /** Whether execution returns a suspended result only after its snapshot is persisted. */
  get suspendPersistedOnReturn(): boolean {
    return true;
  }

  /**
   * Whether this process runs the run's steps, which keep its registered MessageList in sync.
   * Otherwise its readers take each step's response messages from the stream.
   */
  get executesStepsLocally(): boolean {
    return true;
  }

  async readReplayFloor(
    pubsub: PubSub,
    runId: string,
    offset: number | undefined,
  ): Promise<{
    minGeneration?: number;
    keepReplayEvent: (event: AgentStreamEvent) => boolean;
    attachedAtLogIndex: number | undefined;
  }> {
    const history = (await pubsub.getHistory(AGENT_STREAM_TOPIC(runId), 0)) as AgentStreamEvent[];
    const keepReplayEvent = createSupersededEventFilter(history);
    const attachedAtLogIndex = newestLogIndex(history);
    if (!offset) return { keepReplayEvent, attachedAtLogIndex };
    // The floor is the highest generation among the events the client already
    // consumed, i.e. everything below its offset. It is a blunt instrument:
    // `keepReplayEvent` already drops exactly the ranges a later execution
    // declared abandoned, so the floor only exists to stop a stale frame from
    // a lost execution reaching a client that has moved past it.
    //
    // A floor read off the log can only be too low, never too high, and too
    // low is covered by `keepReplayEvent`. So whenever the log holds anything
    // below the offset, use it. Requiring the indices below the offset to be
    // contiguous would be stricter but wrong: one hole from a failed append
    // (possible on the non-atomic composed fallback) would fall through to the
    // run's current generation and discard committed output from an earlier
    // generation that was never superseded.
    //
    // Storage is consulted only when the log holds nothing below the offset,
    // which is the case where there is genuinely no evidence. Indices are
    // opaque cursors seeded per log (see MastraServerCache.listPushIndexed),
    // so a log recreated after expiry numbers above an old offset and lands
    // here rather than answering from the wrong segment.
    let first: number | undefined;
    let floor: number | undefined;
    for (const event of history) {
      const index = event.index;
      if (typeof index !== 'number' || index >= offset) continue;
      if (first === undefined || index < first) first = index;
      const generation = event.generation;
      if (typeof generation === 'number' && (floor === undefined || generation > floor)) floor = generation;
    }
    if (first !== undefined) {
      return { minGeneration: floor, keepReplayEvent, attachedAtLogIndex };
    }
    return { minGeneration: await readRunGeneration(this.mastra, runId), keepReplayEvent, attachedAtLogIndex };
  }

  async loadSuspendedIteration(
    workflowsStore: WorkflowsStorage | undefined,
    runId: string,
  ): Promise<{ toolCalls: DurableToolCallInput[]; resumedText?: { priorText: string; stepText: string } }> {
    const outerRun = await workflowsStore?.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
    if (!outerRun) return { toolCalls: [] };
    const outerSnapshot: WorkflowRunState =
      typeof outerRun.snapshot === 'string' ? JSON.parse(outerRun.snapshot) : outerRun.snapshot;
    const iteration = outerSnapshot.context?.[DurableStepIds.AGENTIC_EXECUTION];
    const nestedRunId = iteration?.metadata?.nestedRunId ?? runId;
    const persisted = await workflowsStore?.getWorkflowRunById({
      runId: nestedRunId,
      workflowName: DurableStepIds.AGENTIC_EXECUTION,
    });
    if (!persisted) return { toolCalls: [] };

    const snapshot =
      typeof persisted.snapshot === 'string'
        ? (JSON.parse(persisted.snapshot) as WorkflowRunState)
        : persisted.snapshot;
    const llmStep = snapshot.context?.[DurableStepIds.LLM_EXECUTION];
    if (llmStep?.status !== 'success') return { toolCalls: [] };
    // The step records hold completed iterations (in workflow state, or in the
    // nested input on runs that never seeded them); the LLM output holds the
    // current iteration, which has not reached the accumulator yet.
    const accumulatedSteps: Array<{ text?: string; toolCalls?: DurableToolCallInput[]; finishReason?: string }> =
      readAccumulatedSteps(snapshot.value, snapshot.context.input);
    const toolCalls: DurableToolCallInput[] = [
      ...accumulatedSteps.flatMap(step => step.toolCalls ?? []),
      ...(llmStep.output.toolCalls ?? []),
    ];
    // The text streamed before the suspension belongs to the resumed run's text, as on the
    // plain Agent, which restores it from its own snapshot (#27504).
    const stepText: string = llmStep.output.text ?? '';
    const priorText = accumulatedSteps
      .filter(step => step.finishReason !== 'retry')
      .map(step => step.text ?? '')
      .join('');

    return { toolCalls, resumedText: { priorText, stepText } };
  }

  /** Capture the history boundary so a resumed reader skips its prior segment. */
  async getPubsubOffset(pubsub: PubSub, runId: string): Promise<number | 'latest'> {
    const historyPubsub = pubsub as PubSub & {
      getHistory?: (topic: string) => Promise<unknown[]>;
    };
    if (typeof historyPubsub.getHistory !== 'function') return 'latest';
    try {
      const history = await historyPubsub.getHistory(AGENT_STREAM_TOPIC(runId));
      if (!Array.isArray(history) || history.length === 0) return 'latest';
      // Indices are opaque cursors, not list positions: a log recreated after
      // expiry is epoch-seeded (see MastraServerCache.listPushIndexed), so the
      // boundary is one past the newest numbered frame. Using the history
      // length here would sit below every seeded index and replay the prior
      // segment — including its terminal event — into the resumed reader.
      let newest = -1;
      for (const event of history) {
        const index = (event as { index?: unknown })?.index;
        if (typeof index === 'number' && index > newest) newest = index;
      }
      return newest >= 0 ? newest + 1 : 'latest';
    } catch {
      return 'latest';
    }
  }

  async loadCheckpointScopeGrant(
    workflowsStore: WorkflowsStorage | undefined,
    parent: WorkflowRunState | undefined,
  ): Promise<DurableRunScopeGrant> {
    if (!parent) return intersectDurableRunScopeGrants(undefined);
    const ceiling = parent.context?.input?.state?.scopeGrant;
    const iteration = parent.context?.[DurableStepIds.AGENTIC_EXECUTION];
    if (!iteration) {
      // Before the first iteration, only the committed initializer can seed scopes.
      const initialized = parent.context?.['init-iteration-state'];
      return intersectDurableRunScopeGrants(
        ceiling,
        initialized?.status === 'success' ? initialized.output?.state?.scopeGrant : undefined,
      );
    }
    try {
      const run = await workflowsStore?.getWorkflowRunById({
        runId: iteration.metadata?.nestedRunId ?? parent.runId,
        workflowName: DurableStepIds.AGENTIC_EXECUTION,
      });
      const snapshot: WorkflowRunState | undefined =
        typeof run?.snapshot === 'string' ? JSON.parse(run.snapshot) : run?.snapshot;
      const checkpoints = [snapshot?.context?.input?.state?.scopeGrant];
      const llm = snapshot?.context?.[DurableStepIds.LLM_EXECUTION];
      if (llm?.status === 'success') checkpoints.push(llm.output?.state?.scopeGrant);
      const tool = snapshot?.context?.[DurableStepIds.TOOL_CALL];
      if (tool?.status === 'suspended') {
        const perCall =
          tool.suspendPayload?.__workflow_meta?.foreachOutput ?? ('output' in tool ? tool.output : undefined);
        if (Array.isArray(perCall)) {
          if (!perCall.some(call => call?.status === 'suspended')) checkpoints.push(undefined);
          for (const call of perCall) {
            if (call?.status === 'suspended') checkpoints.push(call.suspendPayload?.scopeGrant);
            if (call?.status === 'success') checkpoints.push(call.output?.scopeGrant);
          }
        } else {
          checkpoints.push(tool.suspendPayload?.scopeGrant);
        }
      } else if (tool?.status === 'success') {
        const results = tool.output;
        if (Array.isArray(results)) checkpoints.push(...results.map(result => result?.scopeGrant));
        else checkpoints.push(undefined);
      }
      return intersectDurableRunScopeGrants(ceiling, ...checkpoints);
    } catch {
      return intersectDurableRunScopeGrants(undefined);
    }
  }

  async loadLatestMessageListState(
    workflowsStore: WorkflowsStorage,
    runId: string,
    fallbackSnapshot: WorkflowRunState,
  ): Promise<unknown> {
    let latest: unknown;
    try {
      const nested = await workflowsStore.getWorkflowRunById({
        runId: lastIterationRunId(fallbackSnapshot, runId),
        workflowName: DurableStepIds.AGENTIC_EXECUTION,
      });
      const snapshot = typeof nested?.snapshot === 'string' ? JSON.parse(nested.snapshot) : nested?.snapshot;
      latest = snapshot && latestMessageListState(snapshot);
    } catch {
      // Fall back to the supplied snapshot.
    }
    latest ??= latestMessageListState(fallbackSnapshot);
    return latest;
  }

  async listActiveRuns(
    agentId: string,
    agentName: string,
    options: DurableAgentListActiveRunsOptions,
  ): Promise<DurableAgentListActiveRunsResult> {
    const { threadId, resourceId, fromDate, toDate, perPage, page } = options;

    if (perPage !== undefined && (!Number.isInteger(perPage) || perPage <= 0)) {
      throw new MastraError({
        id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_INVALID_PER_PAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agentName}" listActiveRuns() requires perPage to be a positive integer.`,
        details: { agentName, perPage },
      });
    }
    if (page !== undefined && (!Number.isInteger(page) || page < 0)) {
      throw new MastraError({
        id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_INVALID_PAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agentName}" listActiveRuns() requires page to be a non-negative integer.`,
        details: { agentName, page },
      });
    }

    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');

    if (!workflowsStore) {
      throw new MastraError({
        id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_NO_STORAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          `DurableAgent "${agentName}" listActiveRuns() requires storage to discover running runs. ` +
          `Register the agent on a Mastra instance with persistent storage (e.g. PostgreSQL, LibSQL). See https://mastra.ai/docs/storage`,
        details: { agentName },
      });
    }

    // Scan every candidate for an exact filtered total, but retain only the requested page.
    const runs: DurableAgentActiveRun[] = [];
    const start = perPage !== undefined && page !== undefined ? page * perPage : 0;
    const end = perPage !== undefined && page !== undefined ? start + perPage : Infinity;
    let total = 0;
    for await (const { run, snapshot } of this.listRunningSnapshots(workflowsStore, {
      resourceId,
      fromDate,
      toDate,
    })) {
      // The persisted workflow input carries the owning agentId. Default-deny:
      // a snapshot without an input or whose agentId does not match this agent
      // is skipped so runs cannot leak across agents sharing the same storage.
      const input = snapshot.context?.input as
        | { agentId?: string; messageListState?: { memoryInfo?: { threadId?: string; resourceId?: string } } }
        | undefined;
      const runAgentId = input?.agentId;
      if (runAgentId !== agentId) continue;

      const memoryInfo = input?.messageListState?.memoryInfo;
      const runThreadId = memoryInfo?.threadId;
      const runResourceId = run.resourceId ?? memoryInfo?.resourceId;
      if (threadId && runThreadId !== threadId) continue;
      if (resourceId && runResourceId !== resourceId) continue;

      const index = total++;
      if (index < start || index >= end) continue;
      runs.push({
        runId: run.runId,
        status: 'running',
        threadId: runThreadId,
        resourceId: runResourceId,
        updatedAt: run.updatedAt,
      });
    }

    return { runs, total };
  }

  /**
   * The persisted snapshots of active runs: `running` ones, and `pending` ones whose start was written. An evented
   * start is stored `pending` with the run's input until a worker takes it, so a start whose caller stopped before
   * any worker took it or settled it stays `pending`; recovery restarts it like a run that stopped while running.
   *
   * Runs leave and enter these statuses while the scan pages, so it doesn't page by offset alone: a run leaving the
   * set would shift a later one past a batch boundary. Each batch instead ends at the oldest `createdAt` read so far,
   * which a run leaving or a newer run starting doesn't move. When a batch is all one or two milliseconds of runs, that
   * bound can't move, so the window is paged by offset and then checked for runs the pages skipped. `pending` is
   * scanned before `running` so a run that starts between the two scans is still listed, and each run is yielded once.
   */
  async *listRunningSnapshots(
    workflowsStore: WorkflowsStorage,
    options: { resourceId?: string; fromDate?: Date; toDate?: Date },
  ) {
    const seen = new Set<string>();
    const summary: { reduces?: boolean } = {};
    for (const status of ['pending', 'running'] as const) {
      // Offset paging, at a fixed `toDate`, is the fallback when ties or the adapter's ordering stop the bound moving.
      let toDate = options.toDate;
      let storagePage = 0;
      let newestFirst = true;
      for (;;) {
        const { runs, total } = await workflowsStore.listWorkflowRuns({
          workflowName: DurableStepIds.AGENTIC_LOOP,
          status,
          ...options,
          toDate,
          perPage: ACTIVE_RUNS_STORAGE_BATCH_SIZE,
          page: storagePage,
        });
        for (const run of runs) {
          if (seen.has(run.runId)) continue;
          let snapshot = run.snapshot;
          if (typeof snapshot === 'string') {
            try {
              snapshot = JSON.parse(snapshot) as WorkflowRunState;
            } catch {
              continue;
            }
          }
          if (!isActiveSnapshot(snapshot)) continue;
          seen.add(run.runId);
          yield { run, snapshot };
        }
        // Stop also when an adapter ignores pagination and returns everything. A full first page isn't trusted to be
        // the last: adapters count in a separate query, so a run finishing in between can lower `total` below an unread
        // run. Later pages that stop on `total` are covered by the skipped-run check.
        if (
          runs.length !== ACTIVE_RUNS_STORAGE_BATCH_SIZE ||
          (storagePage > 0 && (storagePage + 1) * ACTIVE_RUNS_STORAGE_BATCH_SIZE >= total)
        ) {
          if (storagePage > 0 && newestFirst) {
            yield* this.#listSkippedSnapshots(workflowsStore, status, options, options.fromDate, toDate, seen, summary);
          }
          break;
        }

        // The bound relies on `listWorkflowRuns()` listing newest `createdAt` first, which adapters that sort do. A batch
        // that isn't in that order turns the bound off, so adapters that don't sort keep offset paging. A batch sharing
        // one `createdAt` doesn't show the order (an oldest-first adapter lists it the same way), so it isn't bounded.
        const createdAt = runs.map(run => new Date(run.createdAt).getTime());
        newestFirst &&= createdAt.every((time, i) => i === 0 || time <= createdAt[i - 1]!);
        // Keep the oldest row's millisecond in range: rows sharing it may not have been read, and the adapter may
        // store `createdAt` more precisely than the `Date` it returns. Rows read again are skipped above.
        const oldestTime = createdAt[createdAt.length - 1]!;
        const oldest = new Date(oldestTime + 1);
        const nextToDate = options.toDate && options.toDate < oldest ? options.toDate : oldest;
        if (newestFirst && oldestTime < createdAt[0]! && (!toDate || nextToDate < toDate)) {
          if (storagePage > 0) {
            // Rows skipped while paging by offset sort before this batch's first row, so they're at or after its
            // oldest one. Rows older than that are read under the new bound.
            const fromDate =
              options.fromDate && options.fromDate.getTime() > oldestTime ? options.fromDate : new Date(oldestTime);
            yield* this.#listSkippedSnapshots(workflowsStore, status, options, fromDate, toDate, seen, summary);
          }
          toDate = nextToDate;
          storagePage = 0;
        } else {
          storagePage++;
        }
      }
    }
  }

  /**
   * After the scan has paged a window of runs by offset, lists the ones it skipped. A run changing status while the
   * window is paged shifts the others, so offset pages can skip a run that stayed active. One summary read lists every
   * run in the window at a single moment, with small rows; any run in it the pages didn't return is read by ID. Adapters
   * that ignore `summary` would return full snapshots for the whole window, so they're left as offset paging alone.
   */
  async *#listSkippedSnapshots(
    workflowsStore: WorkflowsStorage,
    status: 'pending' | 'running',
    options: { resourceId?: string; fromDate?: Date; toDate?: Date },
    fromDate: Date | undefined,
    toDate: Date | undefined,
    seen: Set<string>,
    summary: { reduces?: boolean },
  ) {
    const query = { workflowName: DurableStepIds.AGENTIC_LOOP, status, ...options, fromDate, toDate, summary: true };
    if (summary.reduces === undefined) {
      const { runs } = await workflowsStore.listWorkflowRuns({ ...query, perPage: 1, page: 0 });
      let snapshot: unknown = runs[0]?.snapshot;
      if (typeof snapshot === 'string') {
        try {
          snapshot = JSON.parse(snapshot);
        } catch {
          snapshot = undefined;
        }
      }
      // Nothing in the window to test with: decide on a later window.
      if (!snapshot || typeof snapshot !== 'object') return;
      summary.reduces = !('context' in snapshot);
    }
    if (!summary.reduces) return;

    const { runs } = await workflowsStore.listWorkflowRuns({ ...query, perPage: false });
    for (const { runId } of runs) {
      if (seen.has(runId)) continue;
      const run = await workflowsStore.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
      if (!run) continue;
      let snapshot = run.snapshot;
      if (typeof snapshot === 'string') {
        try {
          snapshot = JSON.parse(snapshot) as WorkflowRunState;
        } catch {
          continue;
        }
      }
      if (!isActiveSnapshot(snapshot)) continue;
      seen.add(runId);
      yield { run, snapshot };
    }
  }

  /**
   * Whether the run's persisted snapshot is still active (see {@link listRunningSnapshots}). Without storage,
   * or with an unreadable snapshot, answers true so `recover()` reports why.
   */
  async isRunningSnapshot(runId: string): Promise<boolean> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    if (!workflowsStore) return true;
    const persisted = await workflowsStore.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
    if (!persisted) return false;
    if (typeof persisted.snapshot !== 'string') return isActiveSnapshot(persisted.snapshot);
    try {
      return isActiveSnapshot(JSON.parse(persisted.snapshot) as WorkflowRunState);
    } catch {
      return true;
    }
  }

  untrackedRunLiveness(runId: string, workflowInput: DurableAgenticWorkflowInput) {
    const { threadId, resourceId } = readRunThread(workflowInput);
    if (!threadId) return undefined;
    return {
      isLive: (threadPubSub: PubSub | undefined) =>
        agentThreadStreamRuntime.isRunHoldingThreadLease(threadPubSub, runId, threadId, resourceId),
      ttlMs: agentThreadStreamRuntime.threadLeaseTtlMs,
    };
  }

  raceFenceLoss<T>(operation: Promise<T>, executionFence: ExecutionFence): Promise<T> {
    const lost = new Promise<never>((_, reject) => executionFence.onLost(reject));
    // The loser of the race must not surface as an unhandled rejection.
    lost.catch(() => {});
    return Promise.race([operation, lost]);
  }

  /**
   * Record the abort of a parked run in shared storage, so a resume on any server
   * refuses it. The in-process resume fence only covers this process. The status
   * moves from `suspended` to `canceled` with a guarded write: a resume that claimed
   * the run first has already moved it to `running`, and that run is stopped by the
   * abort request instead. Stores that cannot enforce the guard atomically get the
   * same check on a best-effort basis, so a finished or running run is never marked
   * canceled. Stores without concurrent updates (some don't implement
   * `updateWorkflowState`) get the canceled status by rewriting the run's snapshot,
   * which every store supports. Resolves whether this call canceled the parked run.
   * Storage errors propagate: an abort acknowledged without this write would not stop
   * another server from resuming the run.
   */
  async cancelParkedRun(runId: string): Promise<boolean> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    if (!workflowsStore) return false;
    const workflowName = DurableStepIds.AGENTIC_LOOP;
    if (workflowsStore.supportsConcurrentUpdates()) {
      if ((await workflowsStore.loadWorkflowRunStatus({ workflowName, runId })) !== 'suspended') return false;
      const updated = await workflowsStore.updateWorkflowState({
        workflowName,
        runId,
        opts: { status: 'canceled', expectedStatus: 'suspended' },
      });
      return updated !== undefined;
    }
    const run = await workflowsStore.getWorkflowRunById({ runId, workflowName });
    const snapshot = typeof run?.snapshot === 'string' ? (JSON.parse(run.snapshot) as WorkflowRunState) : run?.snapshot;
    if (snapshot?.status !== 'suspended') return false;
    const written = await workflowsStore.persistWorkflowSnapshot({
      workflowName,
      runId,
      resourceId: run?.resourceId,
      snapshot: { ...snapshot, status: 'canceled' },
      expectedStatus: 'suspended',
    });
    return written !== false;
  }

  /**
   * Close the stored signals of a parked run that was aborted. Call it before
   * the snapshot is deleted and before the abort terminal is published.
   * Returns nothing to wait for when this engine's runs never store signals.
   * Resolves `false` when the run was left open: its committed state could not
   * be determined yet, or the close did not commit.
   */
  closeParkedRunSignals(_runId: string): Promise<boolean> | undefined {
    return undefined;
  }

  /**
   * Close the stored signals of a run whose saved snapshot already ended, for a recovery that only replays that end:
   * no step of it runs to close them. Closed with the consumed ids its committed state records; left open when those
   * can't be read, for the thread's next run to settle as it settles any ended run.
   */
  async closeEndedRunSignals(runId: string, snapshot: WorkflowRunState, fence: RunFence): Promise<void> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    const input = (snapshot.context as Record<string, any> | undefined)?.input;
    if (!workflowsStore) return;
    const consumedIds = input?.signalsStored ? await this.committedConsumedSignalIds(workflowsStore, snapshot) : [];
    if (!consumedIds) return;
    await closeStoredSignalRun({
      mastra: this.mastra,
      runId,
      input,
      state: { [CONSUMED_SIGNAL_IDS_KEY]: consumedIds },
      fence,
    });
  }

  /**
   * The latest committed workflow state of a parked run, or `undefined` when
   * it can't be determined. Until the loop's snapshot is saved as suspended
   * (or canceled from there), the suspended iteration's state may not have
   * reached it. While the run parks inside an iteration, the state is that
   * iteration's own run: the same run a resume continues.
   */
  async parkedRunState(
    workflowsStore: WorkflowsStorage,
    snapshot: WorkflowRunState,
  ): Promise<{ state: unknown } | undefined> {
    if (snapshot.status !== 'suspended' && snapshot.status !== 'canceled') return undefined;
    const context = snapshot.context as Record<string, any>;
    const suspended = Object.entries(context).find(
      ([, result]) => result?.status === 'suspended' && result.suspendPayload?.__workflow_meta?.runId,
    );
    if (!suspended) return { state: context.__state ?? snapshot.value };
    const [workflowName, result] = suspended;
    const nested = await workflowsStore
      .loadWorkflowSnapshot({ workflowName, runId: result.suspendPayload.__workflow_meta.runId })
      .catch(() => null);
    if (!nested) return undefined;
    const nestedContext = nested.context as Record<string, any> | undefined;
    return { state: nestedContext?.__state ?? nested.value };
  }

  /**
   * The committed consumed signal ids of a run that no longer runs, or `undefined` while they can't be determined.
   * A parked or canceled run reads them from the state of the iteration it parked in, `undefined` while that state
   * can't be read. A run that ended otherwise, or stopped where nothing continues it, saved its consumed set with each
   * transcript it committed, in its loop's state and in the state of the iteration it ran last: every id in either
   * was committed, so both count. `undefined` when neither state was saved.
   */
  committedConsumedSignalIds = async (
    workflowsStore: WorkflowsStorage,
    snapshot: WorkflowRunState,
  ): Promise<string[] | undefined> => {
    if (snapshot.status === 'suspended' || snapshot.status === 'canceled') {
      const committed = await this.parkedRunState(workflowsStore, snapshot);
      return committed ? readConsumedSignalIds(committed.state) : undefined;
    }
    const stateOf = (run: WorkflowRunState | null | undefined) =>
      (run?.context as Record<string, any> | undefined)?.__state ?? run?.value ?? undefined;
    const iterationRunId = lastIterationRunId(snapshot, snapshot.runId);
    const iteration = iterationRunId
      ? await workflowsStore.loadWorkflowSnapshot({
          workflowName: DurableStepIds.AGENTIC_EXECUTION,
          runId: iterationRunId,
        })
      : null;
    const states = [stateOf(snapshot), stateOf(iteration)].filter(state => state !== undefined && state !== null);
    if (!states.length) return undefined;
    return [...new Set(states.flatMap(state => readConsumedSignalIds(state)))];
  };

  /**
   * Admits the agent's runs only when it has a memory of its own, Mastra's workflows store claims runs with
   * generations, and the memory store implements `tryAdmitSignalRun` and fences run writes. The memory store also
   * either shares its signal rows across processes, or is the in-memory store over the same database as Mastra's
   * workflows store, not declaring its rows shared, with Mastra's bus and every bus in `buses` staying in this
   * process. What the storages say is kept per pair of Mastra and memory storages, so a swapped storage is asked
   * again; the buses are read at every call. A storage failure rejects, is not kept, and is asked again.
   */
  threadAdmissionStore(
    memory: MastraMemory | undefined,
    resolveMemory: () => Promise<MastraMemory | undefined>,
    buses: () => (PubSub | undefined)[],
  ): SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined> {
    const mastraStorage = this.mastra?.getStorage();
    if (!memory || !mastraStorage) return undefined;
    // A memory without storage of its own reads Mastra's, which `resolveMemory` gives it.
    const memoryStorage = memory.hasOwnStorage ? memoryStorageOf(memory) : mastraStorage;
    if (!memoryStorage) return undefined;
    let answers = admissionAnswers.get(mastraStorage);
    if (!answers) admissionAnswers.set(mastraStorage, (answers = new WeakMap()));
    const known = answers.get(memoryStorage);
    if (known instanceof Promise) return this.#admissionWhenSettled(known, buses);
    if (known !== undefined) return this.#admissionOf(known, buses);
    const byMemory = answers;
    const resolution: Promise<StorageAdmission | null> = (async () => {
      const workflowsStore = await mastraStorage.getStore('workflows');
      if (!(await supportsRunFencing(workflowsStore))) return null;
      const signalsStore = await pendingSignalsStoreOf(await resolveMemory());
      if (!hasInMemoryBacking(signalsStore)) {
        const shared = await admissionStoreOf(signalsStore);
        return shared ? { store: shared, inProcess: false } : null;
      }
      // An in-memory store's thread pointers and fences stay in this process, so it admits only runs whose claims
      // are in the same database, and never when it declares its rows shared across processes.
      if (
        !signalsStore ||
        signalsStore.pendingSignalsSharedAcrossProcesses ||
        typeof signalsStore.tryAdmitSignalRun !== 'function' ||
        !sameInMemoryBacking(signalsStore, workflowsStore) ||
        !(await supportsRunFencing(signalsStore))
      ) {
        return null;
      }
      return { store: signalsStore as SignalRunAdmissionStore, inProcess: true };
    })().then(
      answer => {
        byMemory.set(memoryStorage, answer);
        return answer;
      },
      error => {
        if (byMemory.get(memoryStorage) === resolution) byMemory.delete(memoryStorage);
        throw error;
      },
    );
    byMemory.set(memoryStorage, resolution);
    return this.#admissionWhenSettled(resolution, buses);
  }

  /**
   * `#admissionOf` once `resolution` settles. A caller that only reads a settled answer (`maySignalsBeStored`) starts
   * this without awaiting it; its failure must not surface as an unhandled rejection. Callers that await it still get
   * the rejection.
   */
  #admissionWhenSettled(
    resolution: Promise<StorageAdmission | null>,
    buses: () => (PubSub | undefined)[],
  ): Promise<SignalRunAdmissionStore | undefined> {
    const answer = resolution.then(settled => this.#admissionOf(settled, buses));
    answer.catch(() => {});
    return answer;
  }

  /**
   * The store `answer` admits through, or `undefined` for an in-process store while any bus reaches other processes:
   * a run of another process, which the in-process store can't see, could then hold the thread.
   */
  #admissionOf(
    answer: StorageAdmission | null,
    buses: () => (PubSub | undefined)[],
  ): SignalRunAdmissionStore | undefined {
    if (!answer) return undefined;
    if (!answer.inProcess) return answer.store;
    const mastraBus = this.mastra?.pubsub;
    if (!mastraBus || reachesOtherProcesses(mastraBus)) return undefined;
    return buses().every(bus => !bus || !reachesOtherProcesses(bus)) ? answer.store : undefined;
  }

  /** Runs on Mastra's shared log, and runs admitted to their threads, keep their signals in storage. */
  mayStoreSignals(
    logger: IMastraLogger,
    admission: () => SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>,
  ): boolean | Promise<boolean> {
    if (this.usesSharedRunLog(logger)) return true;
    const store = admission();
    return store instanceof Promise ? store.then(admitting => admitting !== undefined) : store !== undefined;
  }

  /** A lookup that fails reads as for a run that takes the lease. */
  admittedOrLeased<T>(
    admission: () => SignalRunAdmissionStore | undefined | Promise<SignalRunAdmissionStore | undefined>,
    admitted: (store: SignalRunAdmissionStore) => T | Promise<T>,
    leased: () => T | Promise<T>,
  ): T | Promise<T> {
    const store = admission();
    if (!(store instanceof Promise)) return store ? admitted(store) : leased();
    return store.then(
      found => (found ? admitted(found) : leased()),
      () => leased(),
    );
  }

  /**
   * The run a thread abort stops when no run here answered: the thread's signal run where `admission` admits this
   * agent's runs, else the thread lease owner. Like the lease key, the thread counts only under its own resource: a
   * call without one finds only a run without one, which takes the lease.
   */
  async threadHolderRunId(
    pubsub: PubSub | undefined,
    thread: AgentThreadIdentityOptions,
    admission: SignalRunAdmissionStore | undefined,
  ): Promise<string | undefined> {
    if (!admission || !thread.resourceId) return agentThreadStreamRuntime.getThreadLeaseOwnerRunId(pubsub, thread);
    const { threadId } = thread;
    const [stored, signalRunId] = await Promise.all([
      admission.getThreadById({ threadId }),
      admission.getSignalRun({ threadId }),
    ]);
    if (stored?.resourceId !== thread.resourceId) return undefined;
    const runId = signalRunId ?? undefined;
    // A bus that reaches no other process reaches only a run this process holds on that bus.
    if (!runId || !pubsub || reachesOtherProcesses(pubsub) || isRunRegisteredOnBus(runId, pubsub)) return runId;
    return agentThreadStreamRuntime.getThreadLeaseOwnerRunId(pubsub, thread);
  }

  /**
   * What a run that finds its thread held by a run that stopped while `running` does about it. With automatic recovery
   * it starts that run's recovery, as the next boot or re-check would; otherwise nothing ever continues the run, so it
   * takes the thread over.
   */
  strandedHolderVerdict(): 'recover' | 'retire' {
    return this.mastra?.recoveryConfig?.durableAgents === 'auto' ? 'recover' : 'retire';
  }

  /**
   * The admission a writable start makes before input processors read the thread's history, or `undefined` when the
   * run takes the thread lease. Asked before preparation adds the run's input: a run that may wait adds it after it.
   */
  beforeHistoryRead(run: ThreadAdmissionRun): Promise<ThreadAdmitter | undefined> {
    return this.threadAdmission(run, 'start');
  }

  /**
   * Runs before a recovered run continues, after its memory fence is raised. A writable recovered run of a thread
   * must still be (or become) its thread's signal run, in one attempt: a thread another run took is refused, never
   * retired, from here. A saved end is replayed without running a step, so no step closes the run's signals: they
   * are closed here, so the run does not keep the thread after its end is replayed. A read-only run is neither admitted
   * nor takes the lease.
   */
  async beforeRecoveredRun(
    run: ThreadAdmissionRun,
    workflowInput: DurableAgenticWorkflowInput,
    snapshot: WorkflowRunState,
    entry: { threadAdmitted?: boolean },
  ): Promise<void> {
    const { threadId, resourceId } = readRunThread(workflowInput);
    if (!threadId || !resourceId) return;
    const admit = await this.threadAdmission(run, 'recovery');
    if (!admit) return;
    if (!workflowInput.state?.memoryConfig?.readOnly) await admit({ threadId, resourceId });
    entry.threadAdmitted = true;
    const { executionFence } = run;
    if (
      executionFence.generation !== undefined &&
      (snapshot.status === 'success' || snapshot.status === 'failed' || snapshot.status === 'tripwire')
    ) {
      await this.closeEndedRunSignals(executionFence.runId, snapshot, {
        runId: executionFence.runId,
        generation: executionFence.generation,
        ownerId: executionFence.executionId,
      });
    }
  }

  /**
   * The admission that makes `run` its thread's signal run, or `undefined` when the run takes the thread lease: its
   * claim has no generation, or `threadAdmissionStore` names no store.
   */
  async threadAdmission(
    run: ThreadAdmissionRun,
    mode: 'start' | 'resume' | 'recovery',
  ): Promise<ThreadAdmitter | undefined> {
    const { executionFence } = run;
    if (executionFence.generation === undefined) return undefined;
    const store = await run.admissionStore();
    if (!store) return undefined;
    const fence = {
      runId: executionFence.runId,
      generation: executionFence.generation,
      ownerId: executionFence.executionId,
    };
    return thread =>
      this.#admitThreadRun({
        ...run,
        ...thread,
        store,
        fence,
        mode,
        waitForHolder: (holder, live) => run.waitForHolder(thread, holder, live),
      });
  }

  /**
   * Makes the caller the thread's signal run, however long the thread is held. A live holder is waited for with the
   * thread's existing wait, then the caller tries again, so a caller that loses the thread to another waiter waits for
   * that one next. A holder that nothing existing ever moves off the thread (parked, ended, or stopped where nothing
   * recovers it), of any agent, is retired by a nonforced takeover of its run claim, as `tryRecover` claims a run, a
   * raised memory fence, a revalidation and an admission that names it as the exact predecessor with its committed
   * consumed signal ids. A crashed holder this engine recovers is recovered by its own agent, then waited for.
   *
   * An aborted caller is still admitted to a free thread; refused, it throws the signal's reason without taking over
   * or waiting for the holder. Throws `AgentThreadLeaseConflictError` only for a holder the caller runs inside or a
   * follow-up whose stored message no longer waits, which changes nothing on the thread, and a not-active recovery
   * error for a recovery whose thread another run holds.
   */
  async #admitThreadRun(admission: ThreadAdmission): Promise<void> {
    const { threadId, fence, abortSignal } = admission;
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    // `threadAdmissionStore` named a store only where Mastra's workflows store claims runs with generations.
    if (!workflowsStore) throw new AgentThreadLeaseConflictError(fence.runId, 'an unknown run');
    // Crashed holders this process can't recover: each is retired instead on the next pass.
    const unrecoverable = new Set<string>();
    for (let refused = false; ; refused = true) {
      // A turn that waited here must not take the thread into a process that is stopping: it would hold it unanswered.
      if (refused && this.mastra?.__shuttingDown) {
        throw new DurableExecutionFenceError(EXECUTION_ABANDONED_ERROR_ID, {
          agentId: this.id,
          runId: fence.runId,
          executionId: fence.ownerId,
        });
      }
      const result = await tryAdmit(admission);
      if (result.acquired) return;
      abortSignal?.throwIfAborted();
      const holder = result.holder;
      // The thread was given back while the store answered.
      if (holder === null) continue;
      if (admission.mode === 'recovery') throw admissionRefusal(admission, holder, 'held-by-another-run');
      // The caller runs inside the holder's execution (a tool of the holder's run started this one): waiting would
      // never end. Read from the execution's scope, since a caller may reuse an ended turn's request context.
      if (currentRunFenceScope()?.generationFor?.(holder) !== undefined) {
        throw admissionRefusal(admission, holder, 'nested');
      }
      const verdict = await this.#judgeHolder(workflowsStore, holder, {
        claimed: false,
        recoverable: !unrecoverable.has(holder),
      });
      switch (verdict.kind) {
        case 'wait':
          break;
        case 'retire':
          if (await this.#retireAndAdmit(workflowsStore, holder, verdict, admission)) return;
          // Declined: another run is taking the holder over, or the holder itself continues. Wait for that.
          break;
        case 'recover': {
          admission.logger?.info?.('Recovering the crashed signal run of a thread', { threadId, holder });
          const recovering = runOutsideCallerContext(() => admission.recoverHolder(holder, verdict.agentId)).catch(
            error => {
              admission.logger?.warn?.('Could not recover the crashed signal run of a thread', {
                threadId,
                holder,
                error,
              });
              return true;
            },
          );
          if (!(await untilAborted(recovering, abortSignal))) {
            unrecoverable.add(holder);
            continue;
          }
          break;
        }
      }
      await untilAborted(admission.waitForHolder(holder, verdict.kind === 'wait'), abortSignal);
    }
  }

  /**
   * What a contender may do about `holder`, from existing facts only: its run claim and its saved loop snapshot.
   * `claimed` is set for the revalidation, when the contender itself holds the holder's claim. `recoverable` is unset
   * once this process is known not to be able to recover the holder.
   */
  async #judgeHolder(
    workflowsStore: WorkflowsStorage,
    holder: string,
    { claimed, recoverable }: { claimed: boolean; recoverable: boolean },
  ): Promise<HolderVerdict> {
    // The claim comes first, not together with the snapshot: most holders are live, which needs no snapshot, and one
    // read beside a claim that was just released can predate the holder's end. Holding the claim, there is none to read.
    const ownership = claimed ? null : await workflowsStore.getRunOwnership({ runId: holder });
    if (ownership?.live) return { kind: 'wait' };
    const snapshot = await workflowsStore.loadWorkflowSnapshot({
      workflowName: DurableStepIds.AGENTIC_LOOP,
      runId: holder,
    });
    const generation = ownership?.generation ?? 0;
    if (!snapshot) return { kind: 'retire', reason: 'abandoned-before-checkpoint', snapshot: null, generation };
    const input = (snapshot.context as Record<string, any> | undefined)?.input;
    if (snapshot.status === 'suspended') return { kind: 'retire', reason: 'parked', snapshot, generation };
    // An ended run whose close did not clear the thread (its terminal delivery was abandoned) is settled as that close
    // would, from the consumed set its committed state records.
    if (endedRunStatus(snapshot)) return { kind: 'retire', reason: 'ended', snapshot, generation };
    // A row that no recovery restarts: it has no input (default engine, recovery off), or its run never started.
    if (!input || !isActiveSnapshot(snapshot)) {
      return { kind: 'retire', reason: 'abandoned-before-checkpoint', snapshot, generation };
    }
    return recoverable && this.strandedHolderVerdict() === 'recover'
      ? { kind: 'recover', agentId: input.agentId }
      : { kind: 'retire', reason: 'stopped-unrecovered', snapshot, generation };
  }

  /**
   * A nonforced takeover of a holder that existing facts show is gone, as `tryRecover` claims a run, then an admission
   * past it. Resolves whether the caller was admitted.
   */
  async #retireAndAdmit(
    workflowsStore: WorkflowsStorage,
    holder: string,
    observed: Extract<HolderVerdict, { kind: 'retire' }>,
    admission: ThreadAdmission,
  ): Promise<boolean> {
    const { store, threadId, fence, logger } = admission;
    // An aborted caller never displaces a holder, such as a parked approval.
    admission.abortSignal?.throwIfAborted();
    const claim = await workflowsStore.claimRunOwnership({
      runId: holder,
      ownerId: fence.ownerId,
      leaseMs: EXECUTION_LEASE_TTL_MS,
      expectedGeneration: observed.generation,
    });
    if (!claim.acquired) return false;
    const predecessorFence: RunFence = { runId: holder, generation: claim.record.generation, ownerId: fence.ownerId };
    try {
      // Every successful takeover fences the holder's memory writes, even when the revalidation declines.
      await (store as MemoryStorage).raiseRunFence(predecessorFence);
      const recheck = await this.#judgeHolder(workflowsStore, holder, {
        claimed: true,
        recoverable: observed.reason !== 'stopped-unrecovered',
      });
      if (recheck.kind !== 'retire' || recheck.reason !== observed.reason) return false;
      const input = (recheck.snapshot?.context as Record<string, any> | undefined)?.input;
      const consumed =
        recheck.snapshot && input?.signalsStored
          ? await this.committedConsumedSignalIds(workflowsStore, recheck.snapshot)
          : [];
      logger?.info?.('Retiring the signal run of a thread', { threadId, holder, reason: recheck.reason });
      // When the committed consumed set can't be told, every signal the holder took goes to the next run again.
      return (await tryAdmit(admission, { fence: predecessorFence, consumedIds: consumed ?? [] })).acquired;
    } finally {
      await Promise.all([
        workflowsStore.releaseRunOwnership(predecessorFence).catch(() => false),
        // For retention, as when an execution settles: the holder may never run again. Retired, the fence still refuses
        // the holder's older writes, and an approval that resumes the holder raises a later one.
        (store as MemoryStorage).retireRunFence(predecessorFence).catch(() => false),
      ]);
    }
  }

  async isRunCanceledInStorage(runId: string): Promise<boolean> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    const status = await workflowsStore?.loadWorkflowRunStatus({ workflowName: DurableStepIds.AGENTIC_LOOP, runId });
    return status === 'canceled';
  }

  async claimExecution(
    runId: string,
    mode: 'acquire' | 'recover' | 'takeover',
    pubsub: PubSub,
    logger: IMastraLogger,
    untrackedRun?: UntrackedRunLiveness,
  ): Promise<ExecutionFence> {
    const fence = await ExecutionFence.claim({
      leaseProvider: resolveLeaseProvider(pubsub),
      workflowsStore: await this.mastra?.getStorage()?.getStore('workflows'),
      agentId: this.id,
      runId,
      mode,
      untrackedRun,
      logger: logger,
    });
    return fence;
  }

  async warnIfUnfenced(
    store: WorkflowsStorage | MemoryStorage | undefined,
    domain: 'workflows' | 'memory',
    guardrailLogger: IMastraLogger | undefined,
  ): Promise<boolean> {
    if (!store || (await supportsRunFencing(store).catch(() => true))) return false;
    if (unfencedStoresWarned.has(store)) return true;
    unfencedStoresWarned.add(store);
    const consequence =
      domain === 'workflows'
        ? `Recovery can only tell that a run is still live through the pubsub lease, which works only when every instance shares the pubsub, and writes from an execution that lost its run are not rejected. A run recovered while it is still live can end with the stale execution's output.`
        : `When recovery takes a run over, the memory writes (messages, threads, working memory) of the execution that lost it are not rejected.`;
    guardrailLogger?.warn(
      `DurableAgent '${this.id}': the ${domain} store (${store.constructor.name}) can't fence run writes. ${consequence} ` +
        `Use a storage adapter that supports run fencing.`,
    );
    return true;
  }

  fenceRunPubSub(
    executionFence: ExecutionFence | undefined,
    abortController: AbortController | undefined,
    pubsub: PubSub,
    _logger: IMastraLogger,
  ): PubSub {
    if (!executionFence) return pubsub;
    const produced = this.withStreamProducer(executionFence, pubsub);
    executionFence.onLost(error => {
      if (abortController && !abortController.signal.aborted) abortController.abort(error);
    });
    return fencePubSub(produced, executionFence);
  }

  protected withStreamProducer(executionFence: ExecutionFence, pubsub: PubSub): PubSub {
    return withExecutionStreamProducer(pubsub, {
      runId: executionFence.runId,
      agentId: this.id,
      mastra: this.mastra,
      claim: executionFence.claim,
    });
  }

  async deleteRunSnapshots(runId: string, workflow: DurableWorkflow): Promise<void> {
    try {
      await workflow.deleteWorkflowRunById(runId);
      const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
      await workflowsStore?.deleteWorkflowRunById({
        runId,
        workflowName: DurableStepIds.AGENTIC_EXECUTION,
      });
    } catch (error) {
      this.mastra
        ?.getLogger?.()
        ?.warn?.(`[DurableAgent] Failed to delete workflow snapshot rows after terminal state`, { runId, error });
    }
  }

  /** The workflow engine this agent's loop runs on. */
  resolveWorkflowEngine(_logger: IMastraLogger): 'default' | 'evented' {
    return 'default';
  }

  /** Start the workers that run this agent's steps, when they run on workers. */
  async ensureEngineWorkersStarted(_logger: IMastraLogger): Promise<void> {}

  /** Whether the error handler of a failed run ends its open step span, given its transport. */
  endsStepOnRunError(_pubsub: PubSub | undefined, _logger: IMastraLogger): boolean {
    return true;
  }

  createWorkflow(options: DurableWorkflowOptions): ReturnType<typeof createDurableAgenticWorkflow> {
    return createDurableAgenticWorkflow({
      maxSteps: options.maxSteps,
      // Resolved, not raw: a hostless evented agent falls back to the default
      // in-process engine (see resolveWorkflowEngine).
      engine: this.resolveWorkflowEngine(options.logger),
      shouldPersistSnapshot: this.resolveShouldPersistSnapshot(options.shouldPersistSnapshot),
      autoStorageVersion: (options.storageVersion ?? this.defaultStorageVersion) === 2,
    });
  }

  readonly recoveryAwarePersistencePolicy: ShouldPersistSnapshotFn = ({ workflowStatus }) => {
    return (
      workflowStatus === 'pending' ||
      workflowStatus === 'paused' ||
      workflowStatus === 'suspended' ||
      (workflowStatus === 'running' &&
        (this.mastra?.recoveryConfig?.durableAgents === 'auto' || this.mastra?.__shuttingDown === true))
    );
  };

  getWorkflow(options: DurableWorkflowOptions) {
    if (!this.#workflow) {
      // Only an explicit version 2 warns: the default falls back to version 1 silently.
      if (options.storageVersion === 2) {
        // Workflow creation is synchronous; inspect the registered store without initializing it.
        const storage = this.mastra?.getStorage();
        const workflowsStore = storage?.stores?.workflows;
        if (workflowsStore && !workflowsStore.supportsRunJournal()) {
          options.guardrailLogger?.warn(
            `DurableAgent '${this.id}' sets storageVersion: 2, which ${storage?.name ?? 'the configured'} storage ` +
              `doesn't support yet; storing new runs as version 1.`,
          );
        }
      }
      this.#workflow = this.createWorkflow(options);
      this.warnOnRiskyPersistencePolicy(options.shouldPersistSnapshot, options.guardrailLogger);
      // Register mastra on the workflow so execution steps can access agents/tools.
      // DurableAgent goes through the normal Agent registration path (not the durable wrapper
      // path that calls addWorkflow), so the workflow isn't registered in Mastra's #workflows.
      // We set mastra directly here instead.
      if (this.mastra) {
        this.#workflow.__registerMastra(this.mastra);
        this.#workflow.__registerPrimitives({
          logger: this.mastra.getLogger(),
          storage: this.mastra.getStorage(),
        });
      }
    }
    return this.#workflow;
  }

  warnOnRiskyPersistencePolicy(
    predicate: ShouldPersistSnapshotFn | undefined,
    guardrailLogger: IMastraLogger | undefined,
  ): void {
    if (this.#warnedPersistencePolicy) return;
    this.#warnedPersistencePolicy = true;
    if (!predicate) return;
    const probe = (workflowStatus: WorkflowRunStatus): boolean => {
      try {
        return predicate({ workflowStatus, stepResults: {} });
      } catch {
        // The predicate depends on data the probe can't fake — assume it
        // persists rather than emitting a false-positive warning.
        return true;
      }
    };
    if (!probe('suspended') || !probe('paused')) {
      guardrailLogger?.warn(
        `DurableAgent '${this.id}': the custom shouldPersistSnapshot policy does not persist 'suspended'/'paused' snapshots. ` +
          `Suspended runs cannot be resumed — human-in-the-loop flows will break.`,
      );
    }
    if (this.mastra?.recoveryConfig?.durableAgents === 'auto' && !probe('running')) {
      guardrailLogger?.warn(
        `DurableAgent '${this.id}': recovery.durableAgents is 'auto' but the custom shouldPersistSnapshot policy does not persist 'running' snapshots. ` +
          `In-flight runs of this agent are invisible to crash recovery (listActiveRuns/recoverActiveRuns).`,
      );
    }
  }
  workflowFailureError(workflowError: unknown, fallbackMessage: string): Error {
    const serialized = (workflowError ?? {}) as {
      code?: unknown;
      id?: unknown;
      message?: unknown;
      details?: { name?: unknown; message?: unknown };
    };
    if (serialized.code === DURABLE_STOP_WHEN_ERROR_ID || serialized.id === DURABLE_STOP_WHEN_ERROR_ID) {
      const error = new Error(
        typeof serialized.details?.message === 'string'
          ? serialized.details.message
          : typeof serialized.message === 'string'
            ? serialized.message
            : fallbackMessage,
      );
      error.name = typeof serialized.details?.name === 'string' ? serialized.details.name : 'Error';
      return markErrorForStreamRejection(error);
    }
    const error = new Error(typeof serialized.message === 'string' ? serialized.message : fallbackMessage);
    const { status, code, expose } = serialized as { status?: unknown; code?: unknown; expose?: unknown };
    if (typeof status === 'number') Object.assign(error, { status });
    if (typeof code === 'string' || typeof code === 'number') Object.assign(error, { code });
    if (typeof expose === 'boolean') Object.assign(error, { expose });
    return error;
  }
  workflowExecutionError(workflowError: unknown, fallbackMessage: string): Error {
    const serialized = (workflowError ?? {}) as { code?: unknown; id?: unknown };
    if (serialized.code === DURABLE_STOP_WHEN_ERROR_ID || serialized.id === DURABLE_STOP_WHEN_ERROR_ID) {
      return this.workflowFailureError(workflowError, fallbackMessage);
    }
    return getErrorFromUnknown(workflowError, { fallbackMessage });
  }

  /**
   * Mark `runId` as being recovered by this process, and return the release.
   * A second `recover()` of the same run in this process fails fast instead
   * of contending for the claim. Across processes the run's execution claim
   * picks the winner.
   */
  claimLocalRecovery(agentId: string, agentName: string, runId: string): () => void {
    const key = JSON.stringify([agentId, runId]);
    if (localRecoveryClaims.has(key)) {
      throw new MastraError({
        id: RECOVER_ALREADY_IN_PROGRESS_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agentName}" recover(${runId}): this process is already recovering this run.`,
        details: { agentName, runId },
      });
    }
    // Duplicate recovery takes precedence over a live execution. Even force
    // recovery must not replace an execution still running in this process.
    const localExecution = ExecutionFence.getLocalActive(runId);
    if (localExecution && !localExecution.isLost()) {
      throw new MastraError({
        id: RECOVER_RUN_ACTIVE_LOCALLY_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agentName}" recover(${runId}): this process is still executing the run. Wait for it to finish instead of recovering it.`,
        details: { agentName, runId },
      });
    }
    const token = crypto.randomUUID();
    localRecoveryClaims.set(key, token);
    return () => {
      if (localRecoveryClaims.get(key) === token) localRecoveryClaims.delete(key);
    };
  }

  async recoveryStore(runId: string, agentName: string, guardrailLogger: IMastraLogger): Promise<WorkflowsStorage> {
    if (!this.mastra) {
      throw new MastraError({
        id: 'DURABLE_AGENT_RECOVER_NO_MASTRA',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agentName}" recover() requires the agent to be registered on a Mastra instance.`,
        details: { agentName, runId },
      });
    }
    this.assertRecoveryActive();
    const store = await this.mastra.getStorage()?.getStore('workflows');
    if (!store) {
      throw new MastraError({
        id: 'DURABLE_AGENT_RECOVER_NO_STORAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          `DurableAgent "${agentName}" recover() requires persistent storage to load the run snapshot. ` +
          `Register the agent on a Mastra instance with persistent storage (e.g. PostgreSQL, LibSQL).`,
        details: { agentName, runId },
      });
    }
    await this.warnIfUnfenced(store, 'workflows', guardrailLogger);
    return store;
  }

  assertRecoveryActive(): void {
    if (this.mastra?.__shuttingDown) {
      throw new MastraError({
        id: RECOVER_SHUTDOWN_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        text: 'Durable recovery stopped because Mastra is shutting down',
      });
    }
  }

  shouldReportRecoveryFailure(error: unknown): boolean {
    const id = (error as { id?: string } | undefined)?.id;
    return (
      id !== RECOVER_SNAPSHOT_NOT_FOUND_ERROR_ID &&
      id !== RECOVER_CHECKPOINT_NOT_AVAILABLE_ERROR_ID &&
      id !== RECOVER_RUN_SUSPENDED_ERROR_ID &&
      id !== RECOVER_RUN_NOT_ACTIVE_ERROR_ID &&
      id !== RECOVER_SHUTDOWN_ERROR_ID
    );
  }

  async restartRun(
    workflow: DurableWorkflow,
    fence: ExecutionFence,
    pubsub: PubSub,
    logger: IMastraLogger,
    resourceId: string | undefined,
    requestContext: RequestContext,
    observabilityContext: ObservabilityContext,
  ) {
    fence.throwIfLost();
    this.assertRecoveryActive();
    await this.ensureEngineWorkersStarted(logger);
    fence.throwIfLost();
    this.assertRecoveryActive();
    const run = await this.raceFenceLoss(workflow.createRun({ runId: fence.runId, resourceId, pubsub }), fence);
    fence.throwIfLost();
    this.assertRecoveryActive();
    const result = await this.raceFenceLoss(run.restart({ requestContext, ...observabilityContext }), fence);
    fence.throwIfLost();
    return result;
  }

  async recoverySupersededFrom(
    workflowsStore: WorkflowsStorage,
    runId: string,
    parentSnapshot: WorkflowRunState,
    getPubsub: () => PubSub,
    getLogger: () => IMastraLogger,
  ): Promise<number | undefined> {
    try {
      const nested = await workflowsStore.getWorkflowRunById({
        runId: lastIterationRunId(parentSnapshot, runId),
        workflowName: DurableStepIds.AGENTIC_EXECUTION,
      });
      const snapshot = typeof nested?.snapshot === 'string' ? JSON.parse(nested.snapshot) : nested?.snapshot;
      if (!snapshot || snapshot.context?.[DurableStepIds.LLM_EXECUTION]?.status === 'success') return;
      const stepIndex = snapshot.context?.input?.iterationCount;
      if (typeof stepIndex !== 'number') return;
      const history = (await getPubsub().getHistory(AGENT_STREAM_TOPIC(runId), 0)) as AgentStreamEvent[];
      const starts = history.filter(
        event =>
          (event.type === AgentStreamEventTypes.ITERATION_START || event.type === AgentStreamEventTypes.STEP_START) &&
          event.stepIndex === stepIndex,
      );
      const latestGeneration = starts.reduce<number | undefined>(
        (latest, event) =>
          typeof event.generation === 'number' ? Math.max(latest ?? event.generation, event.generation) : latest,
        undefined,
      );
      return (
        starts.find(
          event => event.type === AgentStreamEventTypes.ITERATION_START && event.generation === latestGeneration,
        ) ?? starts.find(event => event.generation === latestGeneration)
      )?.index;
    } catch (error) {
      getLogger().warn(`[DurableAgent] recover(${runId}) couldn't locate the uncheckpointed stream tail`, { error });
    }
  }

  /**
   * Reads the durable-agent workflow input from a persisted snapshot and checks
   * that `agent` owns the run. `method` picks the calling API's error ids.
   */
  readWorkflowInput(
    snapshot: WorkflowRunState | undefined,
    agent: { id: string; name: string },
    runId: string,
    method: 'resume' | 'recover',
  ): DurableAgenticWorkflowInput {
    const errorIds = WORKFLOW_INPUT_ERROR_IDS[method];
    const input = snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
    if (!input || input.__workflowKind !== 'durable-agent') {
      throw new MastraError({
        id: errorIds.invalidSnapshot,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        text: `DurableAgent "${agent.name}" ${method}(${runId}): persisted snapshot does not contain a durable-agent workflow input.`,
        details: { agentName: agent.name, runId },
      });
    }
    if (input.agentId !== agent.id) {
      throw new MastraError({
        id: errorIds.agentMismatch,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" ${method}(${runId}): persisted run belongs to agent "${input.agentId}", not "${agent.id}".`,
        details: { agentName: agent.name, runId, ownerAgentId: input.agentId },
      });
    }
    return input;
  }

  async loadRecoverableSnapshot(
    workflowsStore: WorkflowsStorage,
    runId: string,
    agent: { id: string; name: string },
  ): Promise<{
    snapshot: WorkflowRunState;
    workflowInput: DurableAgenticWorkflowInput;
    finishPublishedBeforeCrash: boolean;
    originalSpansEnded: boolean;
    openStepsOf: string[] | undefined;
  }> {
    const persisted = await this.loadPersistedRunSnapshot(workflowsStore, runId);
    if (!persisted) {
      throw new MastraError({
        id: RECOVER_SNAPSHOT_NOT_FOUND_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          `DurableAgent "${agent.name}" recover(${runId}): no persisted workflow snapshot found. ` +
          `The run may have already completed or been cleaned up.`,
        details: { agentName: agent.name, runId },
      });
    }

    const { snapshot } = persisted;
    if (
      snapshot?.status === 'pending' &&
      snapshot.context != null &&
      typeof snapshot.context === 'object' &&
      !Array.isArray(snapshot.context) &&
      !Object.prototype.hasOwnProperty.call(snapshot.context, 'input')
    ) {
      throw new MastraError({
        id: RECOVER_CHECKPOINT_NOT_AVAILABLE_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          `DurableAgent "${agent.name}" recover(${runId}): no restartable checkpoint has been persisted yet. ` +
          `Enable recovery: { durableAgents: 'auto' } or a shouldPersistSnapshot policy that includes ` +
          `"running" before starting the run. Even with persistence enabled, recovery is unavailable ` +
          `until the first running checkpoint is saved.`,
        details: { agentName: agent.name, runId, snapshotStatus: snapshot.status },
      });
    }
    const workflowInput = this.readWorkflowInput(snapshot, agent, runId, 'recover');

    // Recovery re-drives the run with `restart()`, which the engine only accepts
    // for runs that were active when the process stopped (`running`/`waiting`, or
    // a nested `pending` run) plus the terminal snapshots `_restart` short-circuits
    // (`success`/`failed`/`tripwire`). Every other status would otherwise surface
    // as a single "This workflow run was not active" error chunk, asynchronously,
    // long after `recover()` resolved. Reject up front and say what to do instead:
    // a run suspended on a tool call or an approval is continued with `resume()`.
    // Checked again after the claim, since the run may suspend between discovery
    // and the claim.
    const restartable =
      snapshot.status === 'running' ||
      snapshot.status === 'waiting' ||
      snapshot.status === 'success' ||
      snapshot.status === 'failed' ||
      snapshot.status === 'tripwire' ||
      (snapshot.status === 'pending' &&
        snapshot.context != null &&
        Object.prototype.hasOwnProperty.call(snapshot.context, 'input'));
    if (!restartable) {
      throw new MastraError({
        // A suspended run is not orphaned: it waits for resume().
        id: snapshot.status === 'suspended' ? RECOVER_RUN_SUSPENDED_ERROR_ID : RECOVER_RUN_NOT_ACTIVE_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          `DurableAgent "${agent.name}" recover(${runId}): run status is "${snapshot.status}", ` +
          `so the run cannot be recovered. Runs suspended on a tool call or an approval are ` +
          `continued with resume(${runId}, ...), not recover().`,
        details: { agentName: agent.name, runId, snapshotStatus: snapshot.status },
      });
    }

    const finishPublishedBeforeCrash = snapshot.context?.[MAP_FINAL_OUTPUT_STEP_ID]?.status === 'success';
    const results = Object.values(snapshot.context ?? {}) as Array<{ status?: string; resumedAt?: number } | undefined>;
    // The default engine keeps the suspended result until the resumed step finishes.
    const stepSuspended = results.some(result => result?.status === 'suspended');
    // Spans from a segment after resume lived only in the lost process.
    const resumed = stepSuspended || results.some(result => result?.resumedAt != null);
    return {
      snapshot,
      workflowInput,
      finishPublishedBeforeCrash,
      originalSpansEnded: finishPublishedBeforeCrash || resumed,
      // The suspension ended the step it saved, so the crash left none open.
      openStepsOf: stepSuspended ? [] : openStepsOfCrashedSegment(snapshot.requestContext, runId),
    };
  }

  async getSuspendedRequestContextValue({
    mastra,
    agent,
    runId,
    key,
  }: SuspendedRequestContextLookup): Promise<unknown> {
    if (!mastra) {
      throw new MastraError({
        id: 'DURABLE_AGENT_RECOVER_NO_MASTRA',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" __getSuspendedRunRequestContextValue() requires the agent to be registered on a Mastra instance.`,
        details: { agentName: agent.name, runId },
      });
    }

    const workflowsStore = await mastra.getStorage()?.getStore('workflows');
    if (!workflowsStore) {
      throw new MastraError({
        id: 'DURABLE_AGENT_RECOVER_NO_STORAGE',
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text: `DurableAgent "${agent.name}" __getSuspendedRunRequestContextValue() requires persistent storage to load the run snapshot.`,
        details: { agentName: agent.name, runId },
      });
    }

    return this.loadSuspendedRequestContextValue(workflowsStore, runId, agent, key);
  }

  async loadSuspendedRequestContextValue(
    workflowsStore: WorkflowsStorage,
    runId: string,
    agent: { id: string },
    key: string,
  ): Promise<unknown> {
    const persisted = await this.loadPersistedRunSnapshot(workflowsStore, runId);
    if (!persisted) return undefined;
    const workflowInput = persisted.snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
    if (workflowInput?.__workflowKind !== 'durable-agent' || workflowInput.agentId !== agent.id) return undefined;
    return workflowInput.requestContextEntries?.[key];
  }

  async loadPersistedRunSnapshot(workflowsStore: WorkflowsStorage, runId: string) {
    const persisted = await workflowsStore.getWorkflowRunById({ runId, workflowName: DurableStepIds.AGENTIC_LOOP });
    if (!persisted) return undefined;
    const snapshot =
      typeof persisted.snapshot === 'string'
        ? (JSON.parse(persisted.snapshot) as WorkflowRunState)
        : persisted.snapshot;
    return { snapshot };
  }

  async loadRunSnapshot(runId: string): Promise<WorkflowRunState | undefined> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    return workflowsStore ? (await this.loadPersistedRunSnapshot(workflowsStore, runId))?.snapshot : undefined;
  }
  createRun(workflow: DurableWorkflow, options: Parameters<DurableWorkflow['createRun']>[0]): Promise<DurableRun> {
    return workflow.createRun(options);
  }

  releaseRun(workflow: DurableWorkflow, runId: string, run: DurableRun, status: string | undefined): void {
    if (status !== 'suspended' && workflow.runs.get(runId) === run) {
      workflow.runs.delete(runId);
    }
  }

  finishExecution(
    _runId: string,
    _executionFence: ExecutionFence | undefined,
    _sharedExecution: boolean,
    completion: ExecutionCompletion,
  ): ExecutionOutcome {
    if ('error' in completion) {
      return { owner: 'agent', error: this.workflowExecutionError(completion.error, 'Workflow execution failed') };
    }
    return {
      owner: 'agent',
      status: completion.result?.status,
      state: completion.result?.state,
      error:
        completion.result?.status === 'failed'
          ? this.workflowFailureError(completion.result.error, 'Workflow execution failed')
          : undefined,
    };
  }

  startRun(
    run: DurableRun,
    workflowInput: DurableAgenticWorkflowInput,
    requestContext: RequestContext | undefined,
    observabilityContext: ObservabilityContext,
  ) {
    return run.start({
      inputData: workflowInput,
      requestContext,
      actor: workflowInput.options?.actor,
      // A run that keeps its signals in storage and fails here is closed with the consumed set its state ended with.
      ...(workflowInput.signalsStored ? { outputOptions: { includeState: true } } : {}),
      ...observabilityContext,
    });
  }
  resolveShouldPersistSnapshot(predicate?: ShouldPersistSnapshotFn): ShouldPersistSnapshotFn {
    return predicate ?? this.recoveryAwarePersistencePolicy;
  }
  prepareExecution(
    _pubsub: PubSub | undefined,
    _fence: ExecutionFence | undefined,
    _logger: IMastraLogger,
    _guardrailLogger: IMastraLogger | undefined,
  ): { sharedExecution: boolean; usesRunPubSub: boolean } {
    return { sharedExecution: false, usesRunPubSub: true };
  }

  /** Runs after the workflow is resolved, before its run is created. The default engine needs nothing. */
  async beforeStart(_start: ExecutionStart, _logger: IMastraLogger): Promise<void> {}

  /**
   * Runs after the workflow is resolved, before a suspended run is resumed.
   * Starts this process's workers: a resume in a fresh process (or after
   * shutdown()) would otherwise publish events nobody consumes and hang.
   */
  async beforeResume(logger: IMastraLogger): Promise<void> {
    await this.ensureEngineWorkersStarted(logger);
  }
}

/**
 * Evented engine variant. Lives in this module, right after its parent, so the
 * `extends` never runs while `DefaultAgentExecutionEngine` is still loading:
 * this module's imports lead back to `Agent`, which imports both engines.
 */
export class EventedAgentExecutionEngine extends DefaultAgentExecutionEngine {
  #warnedUnfencedSharedExecution = false;
  #resolvedWorkflowEngine: 'default' | 'evented' | null = null;

  // On version 1, an evented run publishes megabytes of workflow events (#30236).
  override readonly defaultStorageVersion: 1 | 2 = 2;

  /** Evented workers may run in another process, which a `stopWhen` function cannot reach. */
  static override inheritedOptionWarnings(options: InheritedExecutionOptions): { kind: string; message: string }[] {
    const warnings = super.inheritedOptionWarnings(options);
    if (options.stopWhen !== undefined) {
      warnings.push({
        kind: 'stopWhen',
        message:
          'Mastra-inherited evented execution does not carry stopWhen to another process. Set maxSteps to bound the run across processes.',
      });
    }
    return warnings;
  }

  // Evented execution can return before the suspended snapshot lands. A run that
  // fell back to the default engine returns only after it is saved.
  override get suspendPersistedOnReturn(): boolean {
    return this.#resolvedWorkflowEngine === 'default';
  }

  override closeParkedRunSignals(runId: string): Promise<boolean> | undefined {
    return this.#closeParkedRunSignals(runId);
  }

  /**
   * Closes the run with what it consumed, read from its latest committed
   * state. When that state can't be determined the run is left open: closing
   * it with a guessed set would delete a taken signal it never delivered, or
   * give one it delivered to the next run again. Its taken rows then go to the
   * thread's next signal run, with the thread's pending rows.
   */
  async #closeParkedRunSignals(runId: string): Promise<boolean> {
    const workflowsStore = await this.mastra?.getStorage()?.getStore('workflows');
    const snapshot = await workflowsStore
      ?.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })
      .catch(() => null);
    if (!snapshot) return false;
    const context = snapshot.context as Record<string, any> | undefined;
    if (!context?.input?.signalsStored) return true;
    const committed = await this.#parkedRunState(workflowsStore!, snapshot);
    if (!committed) return false;
    // `undefined`: the run's deadline closes it, or its store can't be named; either way it is still open.
    return (
      (await closeStoredSignalRun({
        mastra: this.mastra,
        runId,
        input: context.input,
        state: committed.state,
      })) ?? false
    );
  }

  /**
   * The latest committed workflow state of a parked run, or `undefined` when
   * it can't be determined. Until the loop's snapshot is saved as suspended
   * (or canceled from there), the suspended iteration's state may not have
   * reached it. While the run parks inside an iteration, the state is that
   * iteration's own run: the same run a resume continues.
   */
  async #parkedRunState(
    workflowsStore: WorkflowsStorage,
    snapshot: WorkflowRunState,
  ): Promise<{ state: unknown } | undefined> {
    if (snapshot.status !== 'suspended' && snapshot.status !== 'canceled') return undefined;
    const context = snapshot.context as Record<string, any>;
    const suspended = Object.entries(context).find(
      ([, result]) => result?.status === 'suspended' && result.suspendPayload?.__workflow_meta?.runId,
    );
    if (!suspended) return { state: context.__state ?? snapshot.value };
    const [workflowName, result] = suspended;
    const nested = await workflowsStore
      .loadWorkflowSnapshot({ workflowName, runId: result.suspendPayload.__workflow_meta.runId })
      .catch(() => null);
    if (!nested) return undefined;
    const nestedContext = nested.context as Record<string, any> | undefined;
    return { state: nestedContext?.__state ?? nested.value };
  }

  // Workers elsewhere run the steps when this instance runs none (e.g. `MASTRA_WORKERS=false`).
  // Read after the run started its local workers, if it has any.
  override get executesStepsLocally(): boolean {
    return this.mastra?.__hasLocalWorkflowExecution() ?? true;
  }

  /**
   * Evented, unless the agent has no Mastra host or its store can't apply
   * concurrent updates atomically; then the loop falls back to the default
   * in-process engine, with a warning. Resolved once.
   */
  override resolveWorkflowEngine(logger: IMastraLogger): 'default' | 'evented' {
    if (this.#resolvedWorkflowEngine) return this.#resolvedWorkflowEngine;
    let engine: 'default' | 'evented' = 'evented';
    if (!this.mastra) {
      engine = 'default';
      logger.warn(
        `EventedAgent '${this.id}' has no Mastra host; running on the default in-process engine. ` +
          `Register the agent on a Mastra instance (with storage) to get evented execution.`,
      );
    } else {
      // Read `stores` directly rather than `await getStore('workflows')`: engine
      // resolution is synchronous (`getWorkflow()` is), and `getStore()` is only
      // async by signature — it returns `this.stores?.[name]` without awaiting
      // init, so this sees exactly what the engine's own gate sees.
      const storage = this.mastra?.getStorage();
      const workflowsStore = storage?.stores?.workflows;
      if (workflowsStore && !(workflowsStore.supportsConcurrentUpdates?.() ?? false)) {
        engine = 'default';
        logger.warn(
          `EventedAgent '${this.id}' is registered with ${storage?.name ?? 'a'} storage, which does not apply concurrent ` +
            `workflow updates atomically (\`supportsConcurrentUpdates()\`); running the durable loop on the default ` +
            `in-process engine instead. In-flight runs will not resume on their own after a process restart. Use a ` +
            `storage adapter that supports atomic concurrent updates (for example @mastra/libsql, @mastra/pg or ` +
            `@mastra/mysql) to get evented execution.`,
        );
      }
    }
    this.#resolvedWorkflowEngine = engine;
    return engine;
  }

  override async ensureEngineWorkersStarted(logger: IMastraLogger): Promise<void> {
    if (this.resolveWorkflowEngine(logger) === 'evented') {
      await this.mastra?.__ensureExecutionWorkersStarted();
    }
  }

  /** Evented workers publish run frames on Mastra's shared log. */
  override usesSharedRunLog(logger: IMastraLogger): boolean {
    return this.resolveWorkflowEngine(logger) === 'evented';
  }

  /** An evented caller's controller does not confirm that its executor stopped. */
  override confirmsLocalAbort(logger: IMastraLogger): boolean {
    return this.resolveWorkflowEngine(logger) === 'default';
  }

  /**
   * Behind a broker another worker may have ended the open step already, so the
   * worker that handles its failure ends it.
   */
  override endsStepOnRunError(pubsub: PubSub | undefined, logger: IMastraLogger): boolean {
    return this.resolveWorkflowEngine(logger) !== 'evented' || !pubsub || !reachesOtherProcesses(pubsub);
  }

  /** Evented workers don't run under the caller's controller, so a lost fence has nothing local to abort. */
  override fenceRunPubSub(
    executionFence: ExecutionFence | undefined,
    abortController: AbortController | undefined,
    pubsub: PubSub,
    logger: IMastraLogger,
  ): PubSub {
    if (!executionFence) return pubsub;
    if (this.resolveWorkflowEngine(logger) === 'default') {
      return super.fenceRunPubSub(executionFence, abortController, pubsub, logger);
    }
    return this.withStreamProducer(executionFence, pubsub);
  }

  override getWorkflow(options: DurableWorkflowOptions): DurableWorkflow {
    const existing = this.workflow;
    const workflow = super.getWorkflow(options);
    // The WorkflowEventProcessor resolves workflows by id from Mastra's
    // registries, so the loop workflow must be discoverable there. Register it
    // as an (unscoped) internal workflow — it's a per-agent singleton. Without
    // this, every run's events would be unresolvable and the run would hang.
    // Uses the resolved engine so this stays consistent with the workflow
    // instance just created.
    //
    // `distributed`: every process sharing this Mastra setup registers the
    // same loop, so a dedicated worker process can run it. Keeping its events
    // local would strand runs started in a process without workers.
    if (!existing && this.mastra && this.resolveWorkflowEngine(options.logger) === 'evented') {
      this.mastra.__registerInternalWorkflow(workflow, undefined, { distributed: true });
      warnProcessLocalServerCache(this.mastra);
    }
    return workflow;
  }

  override prepareExecution(
    pubsub: PubSub | undefined,
    fence: ExecutionFence | undefined,
    logger: IMastraLogger,
    guardrailLogger: IMastraLogger | undefined,
  ): { sharedExecution: boolean; usesRunPubSub: boolean } {
    const engine = this.resolveWorkflowEngine(logger);
    const sharedTransport = engine === 'evented' && pubsub !== undefined && reachesOtherProcesses(pubsub);
    if (sharedTransport && this.mastra) {
      const mastra = this.mastra;
      // The store resolves asynchronously and this path is sync. The warning never gates the run.
      void Promise.resolve(mastra.getStorage()?.getStore('workflows'))
        .catch(() => undefined)
        .then(store => warnUnsupportedEventedSetup(mastra, store))
        .catch(() => {});
    }
    const sharedExecution = sharedTransport && fence?.generation !== undefined;
    if (sharedTransport && !sharedExecution && !this.#warnedUnfencedSharedExecution) {
      this.#warnedUnfencedSharedExecution = true;
      guardrailLogger?.warn(
        `EventedAgent '${this.id}': shared execution without storage-backed run fencing keeps its existing ` +
          'behavior: API shutdown or loss can interrupt remote workers. Use a shared fencing-capable storage adapter ' +
          'to keep workers running independently of the API process.',
      );
    }
    return { sharedExecution, usesRunPubSub: engine === 'default' };
  }

  /**
   * Starts this process's workers and, for a shared execution, claims the
   * thread lease and records the execution claim.
   */
  override async beforeStart(start: ExecutionStart, logger: IMastraLogger): Promise<void> {
    await this.ensureEngineWorkersStarted(logger);
    const { runId, pubsub, executionFence, requestContext, threadId, resourceId } = start;
    if (!start.sharedExecution || !pubsub || !requestContext || !executionFence || !threadId) return;
    // An admitted run holds no thread lease, and its claim names no thread, so workers renew none for it.
    if (start.threadAdmitted) {
      await executionFence.verify();
      return;
    }
    await agentThreadStreamRuntime.claimDurableThreadLease(
      pubsub,
      runId,
      threadId,
      resourceId,
      executionFence.generation,
      executionFence.executionId,
      true,
    );
    // A takeover can supersede this execution while the thread lease is contended.
    try {
      await executionFence.verify();
    } catch (error) {
      await agentThreadStreamRuntime
        .abandonDurableThreadLease(
          pubsub,
          runId,
          threadId,
          resourceId,
          executionFence.generation,
          executionFence.executionId,
        )
        .catch(releaseError =>
          logger.warn('Failed to release thread lease after losing execution ownership', {
            runId,
            error: releaseError,
          }),
        );
      throw error;
    }
    // Keep the thread stream the start recorded before dispatch, unless a later execution's claim replaced it.
    const recorded = getExecutionClaim(requestContext, runId);
    setExecutionClaim(requestContext, runId, {
      ...executionFence.claim,
      ...(recorded?.executionId === executionFence.executionId && recorded.threadStream
        ? { threadStream: recorded.threadStream }
        : {}),
      threadId,
      resourceId,
    });
  }

  /** Evented runs are left to the workflow's own cleanup. */
  override releaseRun(): void {}

  override finishExecution(
    runId: string,
    executionFence: ExecutionFence | undefined,
    sharedExecution: boolean,
    completion: ExecutionCompletion,
  ): ExecutionOutcome {
    if (!sharedExecution) return super.finishExecution(runId, executionFence, sharedExecution, completion);
    // A start refused before its dispatch reached no worker, so no worker will settle the run or end its streams:
    // this process does, as it does for an execution that is not shared.
    if ('error' in completion && isUndispatched(completion.error)) {
      return super.finishExecution(runId, executionFence, sharedExecution, completion);
    }
    executionFence?.detach();
    if ('error' in completion) {
      // With no successor, only the disconnected observer can close its stream.
      if (
        completion.error instanceof DurableExecutionFenceError &&
        completion.error.id === EXECUTION_UNVERIFIED_ERROR_ID
      ) {
        return { owner: 'workers', error: completion.error };
      }
      this.mastra?.getLogger()?.warn('Evented durable observer disconnected; workers retain settlement authority', {
        runId,
        error: completion.error,
      });
    }
    return { owner: 'workers' };
  }

  override resolveShouldPersistSnapshot(_predicate?: ShouldPersistSnapshotFn): ShouldPersistSnapshotFn {
    return defaultShouldPersistSnapshot;
  }
  override warnOnRiskyPersistencePolicy(
    predicate: ShouldPersistSnapshotFn | undefined,
    guardrailLogger: IMastraLogger | undefined,
  ): void {
    if (predicate)
      guardrailLogger?.warn(
        `EventedAgent '${this.id}': ignoring the shouldPersistSnapshot option. ` +
          'The evented engine requires the full snapshot set (pending|paused|suspended|running) — ' +
          `the initial 'running' write creates the base row that suspend-merges and multi-worker coordination build on.`,
      );
  }
}

/** The engine class for an execution engine selection. */
export function executionEngineClass(engine: 'default' | 'evented'): typeof DefaultAgentExecutionEngine {
  return engine === 'evented' ? EventedAgentExecutionEngine : DefaultAgentExecutionEngine;
}
