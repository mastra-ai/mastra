import { MastraError, ErrorDomain, ErrorCategory } from '../../error';
import type { PubSub } from '../../events/pubsub';
import { reachesOtherProcesses } from '../../events/reach';
import { TOOL_ABORT_GRACE_MS, TOOL_SETTLE_MARGIN_MS } from '../../loop/shared/tool-abort-grace';
import {
  DEADLINE_SAVE_CLAIM_HOLD_MS,
  DEADLINE_SAVE_WAIT_MS,
  createTimeoutAbortSignal,
  isMastraTimeoutError,
  settledOrElapsed,
} from '../../loop/timeout';
import { RequestContext } from '../../request-context';
import type { MemoryStorage, WorkflowsStorage } from '../../storage';
import { runOutsideRunFenceScope } from '../../storage/run-fencing';
import { ChunkFrom } from '../../stream';
import type { ChunkType, ToolCallChunk } from '../../stream/types';
import type { WorkflowRunState } from '../../workflows/types';
import { whenRunStepsSettle } from '../run-lease-fence';
import type { AgentRunRequest, AgentRunRuntime, RunHooks, RunRuntimeHost } from '../run-runtime';
import { AGENT_STREAM_TOPIC } from '../streams/constants';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { releaseRemoteAbortListener } from './abort-transport';
import { AgentStreamEventTypes, shouldRejectStream } from './constants';
import type { DefaultAgentExecutionEngine, TerminalPublishWrapper } from './execution-engine';
import type { DurableExecutionClaim, ExecutionFence, UntrackedRunLiveness } from './execution-fence';
import {
  assertExecutionOwned,
  DurableExecutionFenceError,
  EXECUTION_UNVERIFIED_ERROR_ID,
  executionLeaseKey,
  getExecutionClaim,
  producedThreadStream,
  readRunGeneration,
  resolveLeaseProvider,
  setExecutionClaim,
  supportsRunFencing,
} from './execution-fence';
import {
  boundedThreadWrite,
  getExecutionStreamOwner,
  producedThreadWrite,
  writeProducedThreadParts,
} from './execution-stream-publisher';
import type { ProducedThreadWrite } from './execution-stream-publisher';
import { persistDurableRunInput } from './persist-run-input';
import { observeDurableRun, subscribeToDurableRunStream } from './run-observe';
import type { DurableRunObserveOptions } from './run-observe';
import { recoverActiveDurableRuns, recoverDurableRun } from './run-recovery';
import { endRunSpansWithError, getRunRegistryEntry } from './run-registry';
import type { ExtendedRunRegistry } from './run-registry';
import { resumeDurableRun } from './run-resume';
import type { DurableResumeRequest } from './run-resume';
import { startDurableRun } from './run-start';
import type { DurableRunStart } from './run-start';
import { CONSUMED_SIGNAL_IDS_KEY, closeStoredSignalRun } from './stored-signal-drain';
import { createRunGenerationFilter, emitAbortEvent, emitErrorEvent } from './stream-adapter';
import type { DurableStreamAdapterOptions } from './stream-adapter';
import { threadPartsOfEvent } from './stream-parts';
import type {
  AgentStreamEvent,
  DurableAgentRecoverActiveRunsOptions,
  DurableAgentRecoverActiveRunsResult,
  DurableAgentRecoverOptions,
  DurableAgentStreamResult,
  DurableAgenticWorkflowInput,
  RunRegistryEntry,
} from './types';
import { deadlineMessageListState, runDurableDeadlineOutputPass, transcriptSignalIds } from './workflows/finalize-run';
import { hydrateMessageListState, loadMessageListStateForResume } from './workflows/shared/message-list-state';

export type DurableRunOutcome = { status?: string; error?: Error; state?: unknown; ran?: boolean };

/**
 * Starts and resumes the durable runs of one agent instance and keeps their bookkeeping in
 * this process: execution claims, stream segments, reader and topic ownership, replay
 * floors, the history a resumed or recovered run reloads, run deadlines, and
 * settlement.
 *
 * The agent keeps its protected hooks (`emitError`, `settleExecution`,
 * `deleteRunSnapshots`, `fenceRunPubSub`) as its subclass contract. They
 * forward here, and the runtime calls back through `hooks`, so an override
 * still runs.
 */
export class DurableRunRuntime implements AgentRunRuntime {
  readonly #agent: RunRuntimeHost['agent'];
  readonly #options: RunRuntimeHost;
  readonly #hooks: RunHooks;
  readonly #engineInstance: DefaultAgentExecutionEngine;
  /** The stream segment that currently owns each run's shared state. */
  readonly #segmentOwner = new Map<string, symbol>();
  /** Fences whose reader could not verify terminal ownership; they leave the run's topics alone. */
  readonly #unverifiedReaderFences = new WeakSet<ExecutionFence>();
  /** Canceled parked runs whose abort terminal this process already published. */
  readonly #canceledRunTerminals = new Set<string>();
  readonly #recoveryAttempts = new Map<string, Promise<unknown>>();

  constructor(host: RunRuntimeHost, engine: DefaultAgentExecutionEngine) {
    this.#options = host;
    this.#agent = host.agent;
    this.#hooks = host.hooks;
    this.#engineInstance = engine;
  }

  start<OUTPUT>(request: AgentRunRequest<OUTPUT>): Promise<DurableAgentStreamResult<OUTPUT>> {
    return startDurableRun(this.#run, request);
  }

  resume<OUTPUT>(request: DurableResumeRequest<OUTPUT>): Promise<DurableAgentStreamResult<OUTPUT>> {
    return resumeDurableRun(this.#run, request);
  }

  recover<OUTPUT>(
    runId: string,
    options?: DurableAgentRecoverOptions<OUTPUT>,
  ): Promise<DurableAgentStreamResult<OUTPUT>> {
    return recoverDurableRun(this.#run, runId, options);
  }

  recoverActiveRuns(options: DurableAgentRecoverActiveRunsOptions): Promise<DurableAgentRecoverActiveRunsResult> {
    return recoverActiveDurableRuns(this.#run, options);
  }

  observe<OUTPUT>(
    runId: string,
    options?: DurableRunObserveOptions<OUTPUT>,
  ): Promise<Omit<DurableAgentStreamResult<OUTPUT>, 'runId'> & { runId: string; detach: () => void }> {
    return observeDurableRun(this.#run, runId, options);
  }

  subscribeToRunStream(
    runId: string,
    options: { offset?: number; onComplete?: () => void },
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<() => Promise<void>> {
    return subscribeToDurableRunStream(this.#run, runId, options, onEvent);
  }

  get #run(): DurableRunStart {
    return { runtime: this, host: this.#options, engine: this.#engine };
  }

  suspendSaved(runId: string): Promise<unknown> | undefined {
    return getRunRegistryEntry(runId, this.#mastra)?.workflowExecution;
  }

  /** The agent's local run registry. */
  get registry(): ExtendedRunRegistry {
    return this.#options.registry();
  }

  hasRecoveryAttempt(runId: string): boolean {
    return this.#recoveryAttempts.has(runId);
  }

  startRecoveryAttempt<T>(runId: string, recover: () => Promise<T>): Promise<T> {
    // Defer execution until the map is populated, including synchronous re-entrant callers.
    const attempt = Promise.resolve().then(recover);
    this.#recoveryAttempts.set(runId, attempt);
    const removeAttempt = () => {
      if (this.#recoveryAttempts.get(runId) === attempt) this.#recoveryAttempts.delete(runId);
    };
    void attempt.then(removeAttempt, removeAttempt);
    return attempt;
  }

  get #mastra() {
    return this.#options.getMastra();
  }

  get #engine() {
    return this.#engineInstance;
  }

  get #executionStreamBus() {
    return this.#options.streamBus();
  }

  get #logger() {
    return this.#options.logger();
  }

  get #guardrailLogger() {
    return this.#options.guardrailLogger();
  }

  /**
   * Publish the abort terminal for a parked run this call just canceled. The bus is
   * shared, so observers on every server close now, whichever server later refuses
   * the approval. Only the call that won the cancel publishes. A failed publish does
   * not undo the abort: the cancel is already stored, and a refused resume on this
   * server retries the publish.
   * @param aroundPublish - Runs the publish, so a produced thread stream gets the abort before it and its end after it
   */
  async announceCanceledRun(runId: string, pubsub: PubSub, aroundPublish?: TerminalPublishWrapper): Promise<void> {
    try {
      await this.publishCanceledRunTerminal(runId, pubsub, aroundPublish);
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn?.(`Failed to publish the abort of canceled run ${runId}`, { runId, error });
    }
  }

  /**
   * Publish the abort terminal of a canceled run once per process. Reserved before the
   * publish, so concurrent callers publish once; released if the publish fails, so the
   * next caller retries it.
   * @param aroundPublish - Runs the publish, so a produced thread stream gets the abort before it and its end after it
   */
  async publishCanceledRunTerminal(
    runId: string,
    pubsub: PubSub,
    aroundPublish?: TerminalPublishWrapper,
  ): Promise<void> {
    if (this.#canceledRunTerminals.has(runId)) return;
    this.#canceledRunTerminals.add(runId);
    if (this.#canceledRunTerminals.size > 1000) {
      this.#canceledRunTerminals.delete(this.#canceledRunTerminals.values().next().value!);
    }
    try {
      const data = { steps: [], text: '' };
      const publish = () => emitAbortEvent(pubsub, runId, data);
      await (aroundPublish ? aroundPublish(publish, { type: AgentStreamEventTypes.ABORT, runId, data }) : publish());
    } catch (error) {
      this.#canceledRunTerminals.delete(runId);
      throw error;
    }
  }

  isReaderUnverified(executionFence: ExecutionFence): boolean {
    return this.#unverifiedReaderFences.has(executionFence);
  }

  /**
   * Share the owner of a run this process registered, so other replicas can
   * authorize replay of its history. Lives until {@link clearPubsubTopic}. A
   * failed write only leaves other replicas refusing to replay the run.
   */
  async attachStreamPublisher(runId: string, owner: { resourceId?: string; threadId?: string }): Promise<void> {
    const claim = getRunRegistryEntry(runId, this.#mastra)?.executionFence?.claim;
    const publisher = getExecutionStreamOwner({
      runId,
      agentId: this.#agent.id,
      mastra: this.#mastra,
      agent: this.#agent,
      claim: claim && { ...claim, ...owner },
    });
    await publisher?.ready.catch(error => {
      this.#logger.warn(`[DurableAgent:${this.#agent.id}] run ${runId}: failed to attach its stream publisher`, {
        error,
      });
    });
  }

  scheduleReaderCleanup(executionFence: ExecutionFence, cleanup: () => void) {
    if (this.#unverifiedReaderFences.has(executionFence)) return;
    return this.#executionStreamBus.scheduleCleanup(() => {
      if (!this.#unverifiedReaderFences.has(executionFence)) cleanup();
    });
  }

  owningReaderTerminal(runId: string, executionFence: ExecutionFence) {
    const publisher = getExecutionStreamOwner({
      runId,
      agentId: this.#agent.id,
      mastra: this.#mastra,
      agent: this.#agent,
      claim: executionFence.claim,
    });
    return async (status: 'suspended' | 'finished', generation: number | undefined) => {
      if (generation !== executionFence.generation || !executionFence.ownsRunTopics()) return;
      const currentFence = getRunRegistryEntry(runId, this.#mastra)?.executionFence;
      // A continuation can finish an earlier reader after resume replaced its execution.
      if (currentFence && currentFence !== executionFence) return;
      if (status === 'finished') {
        for (const entry of [this.registry.get(runId), getRunRegistryEntry(runId, this.#mastra)]) {
          if (entry?.executionFence === executionFence) entry.ended = true;
        }
      }
      // The workers settle a run this process detached from. Its terminal event can arrive after the
      // detach, and the reader still delivers it.
      if (executionFence.detached) return;
      try {
        await publisher?.settle(status);
      } catch (error) {
        const unverified = error instanceof DurableExecutionFenceError && error.id === EXECUTION_UNVERIFIED_ERROR_ID;
        // The local reader still finishes, but cannot mutate shared lifecycle state.
        if (unverified) this.#unverifiedReaderFences.add(executionFence);
        // The detach can also land while the write waits in the publisher's queue.
        if (executionFence.detached) return;
        if (!unverified) throw error;
        this.#logger.warn(`[DurableAgent:${this.#agent.id}] run ${runId}: terminal ownership could not be verified`, {
          error,
        });
      }
    };
  }

  /**
   * Liveness of a run without an execution claim, i.e. one started before runs
   * were claimed: a live run keeps renewing its thread's lease. A run without a
   * thread has no signal and counts as not live.
   */
  untrackedRunLiveness(runId: string, workflowInput: DurableAgenticWorkflowInput): UntrackedRunLiveness | undefined {
    const liveness = this.#engine.untrackedRunLiveness(runId, workflowInput);
    if (!liveness) return undefined;
    return {
      isLive: () => liveness.isLive(this.#agent.getPubSub()),
      ttlMs: liveness.ttlMs,
    };
  }

  /**
   * The transcript as of the crash. The loop snapshot's input only has the one the run
   * started with; later steps keep it in the nested execution workflow's state.
   */
  async loadLatestMessageListState(
    workflowsStore: WorkflowsStorage,
    runId: string,
    fallbackSnapshot: WorkflowRunState,
  ): Promise<Awaited<ReturnType<typeof hydrateMessageListState>> | undefined> {
    const latest = await this.#engine.loadLatestMessageListState(workflowsStore, runId, fallbackSnapshot);
    if (!latest) return undefined;
    // Messages memory already stores are kept as refs; restore them so callers
    // see the full rows (e.g. ToolSearch results). loadRecalledMessages has
    // already loaded them, so this normally needs no storage read.
    return hydrateMessageListState(
      { getInitData: () => fallbackSnapshot.context?.input, mastra: this.#mastra },
      latest as Parameters<typeof hydrateMessageListState>[1],
    );
  }

  /**
   * Loads the recalled messages a persisted run keeps as refs in its transcript
   * before resume() or recover() runs anything. A memory storage failure then
   * rejects the call and leaves the run as it was. Failing in a step instead,
   * after a resumed tool already ran, would end the run.
   */
  async loadRecalledMessages(runId: string, snapshot?: WorkflowRunState, requestContext?: RequestContext) {
    if (!snapshot) {
      const workflowsStore = await this.#mastra?.getStorage()?.getStore('workflows');
      snapshot = workflowsStore
        ? (await this.#engine.loadPersistedRunSnapshot(workflowsStore, runId))?.snapshot
        : undefined;
    }
    if (!snapshot) return;
    await loadMessageListStateForResume({
      state: (snapshot.context as Record<string, unknown> | undefined)?.__state ?? snapshot.value,
      getInitData: () => snapshot.context?.input,
      mastra: this.#mastra,
      requestContext,
    });
  }

  /**
   * Raise the memory store the run writes to to the fence's claim before the
   * run touches memory. Settles the fence if a newer claim already covers
   * memory. Memory that cannot be resolved stays unfenced: the run's own
   * memory writes fail the same way. Warns about a memory store that can't
   * fence when the run is being recovered, or when recovery is automatic.
   */
  async coverMemory(fence: ExecutionFence, requestContext: RequestContext, recovering = false): Promise<void> {
    if (fence.generation === undefined) return;
    let store: MemoryStorage | undefined;
    try {
      const memory = await this.#agent.getMemory({ requestContext });
      store = memory ? await memory.storage.getStore('memory') : undefined;
    } catch (error) {
      this.#logger.warn(`[DurableAgent] run ${fence.runId}: memory is not fenced, failed to resolve its store`, {
        runId: fence.runId,
        error,
      });
    }
    if (recovering || this.#mastra?.recoveryConfig?.durableAgents === 'auto') {
      await this.#engine.warnIfUnfenced(store, 'memory', this.#guardrailLogger);
    }
    try {
      await fence.coverMemory(store);
    } catch (error) {
      await fence.settle(async () => {});
      throw error;
    }
  }

  /**
   * Clear retained pubsub state for a run's topics (cached history and, for
   * persistent transports, the underlying stream). Fire-and-forget: the
   * `clearTopic` contract is best-effort and non-throwing.
   *
   * Clears both the agent stream topic and `workflow.events.v2.<runId>`.
   * The agent stream topic is cleared only here, on both engines. For the
   * workflow events topic the engines differ:
   * - Default engine (`DurableAgent`): no other cleanup exists — without
   *   this, CachingPubSub permanently orphans a no-TTL counter key per
   *   completed run.
   * - Evented engine (`EventedAgent`): the WorkflowEventProcessor also
   *   clears `workflow.events.v2.<runId>` via its own delayed,
   *   restart-guarded terminal cleanup. The two clears overlap safely:
   *   `clearTopic` is idempotent and clearing an empty topic is a no-op.
   *
   * This needs no restart guard of its own — the lifecycle facts are
   * engine-agnostic: cleanup timers arm only on terminal outcomes
   * (FINISH/ERROR/ABORT — never SUSPENDED), `resume()` rejects runs whose
   * snapshot isn't `suspended`, and `untilIdle` continuations mint a fresh
   * runId per segment. An execution that lost its run never calls this:
   * the execution that took the run over, in this or another process, may
   * still be writing to both topics, so it clears them when it ends. The one
   * evented-only edge — at-least-once redelivery writing to the workflow
   * events topic after this clear — is covered by the WEP's own cleanup,
   * which reschedules deletion on that run's terminal end.
   */
  clearPubsubTopic(runId: string, entry = getRunRegistryEntry(runId, this.#mastra)): void {
    const publisher = getExecutionStreamOwner({
      runId,
      agentId: this.#agent.id,
      mastra: this.#mastra,
      agent: this.#agent,
      entry,
    });
    if (publisher) void publisher.cleanup();
    else
      void this.#executionStreamBus
        .forRun(this.#agent.__usesSharedRunLog())
        .pubsub.clearTopic(AGENT_STREAM_TOPIC(runId));
    void this.#executionStreamBus
      .forRun(this.#agent.__usesSharedRunLog())
      .pubsub.clearTopic(`workflow.events.v2.${runId}`);
  }

  beginSegment(runId: string): symbol {
    const segment = Symbol(runId);
    this.#segmentOwner.set(runId, segment);
    return segment;
  }

  releaseSegment(runId: string, segment: symbol, entry: RunRegistryEntry): boolean {
    if (this.#segmentOwner.get(runId) !== segment) return false;
    this.#segmentOwner.delete(runId);
    if (this.registry.get(runId) === entry) this.registry.cleanup(runId);
    return true;
  }

  async loadSuspendedIteration(
    runId: string,
  ): Promise<{ toolCalls: ToolCallChunk[]; resumedText?: { priorText: string; stepText: string } }> {
    const workflowsStore = await this.#mastra?.getStorage()?.getStore('workflows');
    const { toolCalls, resumedText } = await this.#engine.loadSuspendedIteration(workflowsStore, runId);
    const toolCallChunks: ToolCallChunk[] = toolCalls.map(toolCall => ({
      type: 'tool-call',
      runId,
      from: ChunkFrom.AGENT,
      payload: {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        args: toolCall.args,
        providerMetadata: toolCall.providerMetadata as ToolCallChunk['payload']['providerMetadata'],
        providerExecuted: toolCall.providerExecuted,
        output: toolCall.output,
      },
    }));
    return { toolCalls: toolCallChunks, resumedText };
  }

  /**
   * Run a workflow leg with suspension chunks/events held back until the leg
   * returns, i.e. until the engine has saved the suspended snapshot. Without
   * this a crash between publishing the question and saving the snapshot
   * leaves a run that `resume()` rejects (#26435).
   */
  async withSuspensionAfterPersist<T>(runId: string, execute: () => Promise<T>): Promise<T> {
    const entry = this.#engine.suspendPersistedOnReturn ? getRunRegistryEntry(runId, this.#mastra) : undefined;
    if (!entry) return execute();
    const pending: Array<() => Promise<void>> = [];
    entry.pendingSuspensionEvents = pending;
    let result: T;
    try {
      result = await execute();
    } finally {
      if (entry.pendingSuspensionEvents === pending) delete entry.pendingSuspensionEvents;
    }
    // Only announce a suspension the engine actually persisted; if persisting failed,
    // the run isn't resumable and the queued events would advertise a dead question.
    if ((result as { status?: string } | undefined)?.status === 'suspended') {
      for (const publish of pending) {
        try {
          await publish();
        } catch (error) {
          this.#logger.warn('Failed to publish deferred suspension event', { runId, error });
        }
      }
    }
    return result;
  }

  /**
   * Claim the run's execution fence (#23734): `acquire` for a new execution
   * segment, `takeover` when recovering an orphaned run. With a
   * `requestContext`, the claim also covers the run's memory store (see
   * {@link coverMemory}).
   */
  async claimExecution(
    runId: string,
    mode: 'acquire' | 'recover' | 'takeover',
    requestContext?: RequestContext,
    untrackedRun?: UntrackedRunLiveness,
  ): Promise<ExecutionFence> {
    const fence = await this.#engine.claimExecution(
      runId,
      mode,
      this.#executionStreamBus.forRun(this.#agent.__usesSharedRunLog()).pubsub,
      this.#logger,
      untrackedRun,
    );
    if (requestContext) await this.coverMemory(fence, requestContext);
    return fence;
  }

  /**
   * A replay from an offset can start past the marker of the execution that
   * took the run over, and would then accept what the lost execution still
   * publishes, its finish included. Start the reader with the floor it would
   * have reached by reading the skipped events: the highest generation among
   * them. Ordinary suspend/resume segments then still replay, since each
   * segment's events precede the next claim. When the transport keeps no
   * history to read, follow the run's current claim instead.
   * Runs fenced by a pubsub lease have no generation and are unaffected.
   * The floor only adds protection, so a failed read must not fail the reconnect;
   * the reader reads the claim again before an event can end its stream.
   */
  async readReplayFloor(
    runId: string,
    offset: number | undefined,
    closeOnSuspend = false,
  ): Promise<
    Pick<
      DurableStreamAdapterOptions,
      'minGeneration' | 'rereadMinGeneration' | 'keepReplayEvent' | 'attachedAtLogIndex'
    > & {
      refreshReplayFilter?: () => Promise<unknown>;
    }
  > {
    const pubsub = this.#executionStreamBus.forRun(this.#agent.__usesSharedRunLog()).pubsub;
    try {
      const {
        keepReplayEvent: initialFilter,
        attachedAtLogIndex: initialAttachedAt,
        ...floor
      } = await this.#engine.readReplayFloor(pubsub, runId, offset);
      let attachedAt = initialAttachedAt;
      const attachedAtLogIndex = closeOnSuspend ? () => attachedAt : undefined;
      let refreshedFilter: Promise<typeof initialFilter> | undefined;
      let currentFilter: typeof initialFilter | undefined;
      // Subscription can replay a newer claim than the snapshot above. Refresh
      // before the first replayed event; live events and later deliveries stay synchronous.
      const refreshReplayFilter = () => {
        refreshedFilter ??= this.#engine
          .readReplayFloor(pubsub, runId, undefined)
          .then(evidence => {
            attachedAt = evidence.attachedAtLogIndex;
            return (currentFilter = evidence.keepReplayEvent);
          })
          .catch(() => (currentFilter = initialFilter));
        return refreshedFilter;
      };
      const keepReplayEvent = (event: AgentStreamEvent): boolean | Promise<boolean> => {
        if (event.index === undefined) return (currentFilter ?? initialFilter)(event);
        if (currentFilter) return currentFilter(event);
        return refreshReplayFilter().then(filter => filter(event));
      };
      return { ...floor, attachedAtLogIndex, keepReplayEvent, refreshReplayFilter };
    } catch (error) {
      this.#logger.warn(`[DurableAgent] Couldn't read the claim of run ${runId}; observing it without a floor`, {
        error,
      });
      return { rereadMinGeneration: () => readRunGeneration(this.#mastra, runId) };
    }
  }

  /** Reconcile only after subscribing, so a completion racing attachment is not lost. */
  async isObservationComplete(runId: string): Promise<boolean> {
    const pubsub = this.#executionStreamBus.forRun(this.#agent.__usesSharedRunLog()).pubsub;
    try {
      const workflowsStore = await this.#mastra?.getStorage()?.getStore('workflows');
      // Read twice before concluding absence/completion. In particular a newer
      // claim must win over terminal replay from the execution it superseded.
      for (let attempt = 0; attempt < 2; attempt++) {
        const history = await pubsub.getHistory(AGENT_STREAM_TOPIC(runId), 0);
        // A newer segment's nonterminal history keeps the observer attached even
        // when ownership reads fail or an older segment ended with suspension.
        const historyGeneration = history.reduce<number | undefined>(
          (floor, event) =>
            event.generation === undefined ? floor : Math.max(floor ?? event.generation, event.generation),
          undefined,
        );
        const latest = history.findLast(
          event =>
            event.generation === undefined || historyGeneration === undefined || event.generation >= historyGeneration,
        );
        if (latest) {
          const type = latest.type === AgentStreamEventTypes.CHUNK ? latest.data?.type : latest.type;
          if (type !== 'finish' && type !== 'error' && type !== 'abort') return false;
        }
        const ownership =
          workflowsStore && (await supportsRunFencing(workflowsStore))
            ? await workflowsStore.getRunOwnership({ runId })
            : undefined;
        const minGeneration = history.reduce<number | undefined>(
          (floor, event) =>
            event.generation === undefined ? floor : Math.max(floor ?? event.generation, event.generation),
          ownership?.generation,
        );
        const keepGeneration = createRunGenerationFilter({ minGeneration });
        let hasHistory = false;
        let terminal = false;
        for (const event of history) {
          if (!(await keepGeneration(event as unknown as AgentStreamEvent))) continue;
          hasHistory = true;
          const type = event.type === AgentStreamEventTypes.CHUNK ? event.data?.type : event.type;
          if (type === 'finish' || type === 'error' || type === 'abort') terminal = true;
        }
        if (!terminal) {
          if (hasHistory || ownership?.live) return false;
          if (getRunRegistryEntry(runId, this.#mastra) || this.registry.get(runId)) return false;
          if (await resolveLeaseProvider(pubsub).getLeaseOwner(executionLeaseKey(this.#agent.id, runId))) {
            return false;
          }
          if (workflowsStore) {
            for (const workflowName of [this.#engine.workflowIds.loop, this.#engine.workflowIds.execution]) {
              const record = await workflowsStore.getWorkflowRunById({ runId, workflowName });
              if (!record) continue;
              const snapshot =
                typeof record.snapshot === 'string'
                  ? (JSON.parse(record.snapshot) as WorkflowRunState)
                  : record.snapshot;
              const input = snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
              if (input?.__workflowKind === 'durable-agent' && input.agentId !== this.#agent.id) {
                throw new MastraError({
                  id: 'DURABLE_AGENT_OBSERVE_AGENT_MISMATCH',
                  domain: ErrorDomain.AGENT,
                  category: ErrorCategory.USER,
                  text: `DurableAgent "${this.#agent.name}" observe(${runId}): persisted run belongs to agent "${input.agentId}", not "${this.#agent.id}".`,
                  details: { agentName: this.#agent.name, runId, ownerAgentId: input.agentId },
                });
              }
              // A failed cleanup can leave terminal snapshots behind. Unknown
              // statuses stay observable, including suspension without a lease.
              if (
                !snapshot ||
                !['success', 'failed', 'tripwire', 'canceled', 'bailed', 'skipped'].includes(snapshot.status)
              ) {
                return false;
              }
            }
          }
        }
      }
      return true;
    } catch (error) {
      if (error instanceof MastraError && error.id === 'DURABLE_AGENT_OBSERVE_AGENT_MISMATCH') throw error;
      // Unavailable lifecycle evidence cannot prove that the producer is gone.
      return false;
    }
  }

  #timedOutExecutions = new WeakSet<ExecutionFence>();

  /**
   * Accepted input of stream()/generate() executions. A total deadline that
   * settles the execution saves the turn from it as a terminal write.
   */
  #runInputs = new WeakMap<ExecutionFence, DurableAgenticWorkflowInput>();

  /**
   * Registry entries of recovered executions whose memory is fenced but which are not registered yet,
   * so a total deadline in that window still saves the turn.
   */
  #recoveredEntries = new WeakMap<ExecutionFence, RunRegistryEntry>();

  /** Runs whose restartable start row this process wrote and may still discard. */
  #restartableStarts = new Set<string>();

  /** Whether a total deadline already settled this execution. */
  isTimedOut(executionFence: ExecutionFence): boolean {
    return this.#timedOutExecutions.has(executionFence);
  }

  /** Keep the accepted input an execution's total deadline saves the turn from. */
  trackRunInput(executionFence: ExecutionFence, input: DurableAgenticWorkflowInput): void {
    this.#runInputs.set(executionFence, input);
  }

  /** Keep a recovered execution's registry entry until the run is registered. */
  trackRecoveredEntry(executionFence: ExecutionFence, entry: RunRegistryEntry): void {
    this.#recoveredEntries.set(executionFence, entry);
  }

  /** The workflow owns the run's restartable start row from here, so a later failure must not delete it. */
  releaseRestartableStart(runId: string): void {
    this.#restartableStarts.delete(runId);
  }

  /** Publishes a run's error. Backs the agent's `emitError` hook. */
  async publishError(
    runId: string,
    error: Error,
    generation?: number,
    aroundPublish?: TerminalPublishWrapper,
  ): Promise<void> {
    // End the root spans on error so the trace exports (mirrors the non-durable map-results-step).
    const bus = this.#mastra?.pubsub ?? this.#agent.getPubSub();
    endRunSpansWithError(runId, error, {
      mastra: this.#mastra,
      endStep: this.#engine.endsStepOnRunError(bus, this.#logger),
    });
    const delivery = shouldRejectStream(error) ? ('reject' as const) : undefined;
    const event = {
      type: AgentStreamEventTypes.ERROR,
      runId,
      data: {
        error: { ...(error instanceof MastraError ? { id: error.id } : {}), name: error.name, message: error.message },
        ...(delivery ? { delivery } : {}),
      },
    };
    const publish = () =>
      runOutsideRunFenceScope(() =>
        emitErrorEvent(
          this.#executionStreamBus.forRun(this.#agent.__usesSharedRunLog()).pubsub,
          runId,
          error,
          generation,
          delivery,
        ),
      );
    await (aroundPublish ? aroundPublish(publish, event) : publish());
  }

  /** Ends an execution segment. Backs the agent's `settleExecution` hook, which documents it. */
  async settle(runId: string, fence: ExecutionFence | undefined, outcome: DurableRunOutcome): Promise<void> {
    const { status, error } = outcome;
    if (fence && this.#timedOutExecutions.has(fence)) return;
    const totalTimeout = isMastraTimeoutError(error) && error.timeoutType === 'total';
    if (fence && totalTimeout) this.#timedOutExecutions.add(fence);
    // A workflow that ran ends a produced thread stream from the worker that handled its end. The total deadline is
    // decided here instead: settling it here settles the run's claim, so the workers' later writes and their settle
    // are refused, and this process's error is the stream's end. So is a failure before anything was dispatched.
    const thread = totalTimeout || !outcome.ran ? 'end' : 'none';
    const reportError = async (reported: Error) => {
      try {
        await this.#hooks.emitError(runId, reported, fence?.generation, thread);
      } catch (publishError) {
        this.#logger.warn(`Failed to publish error event for run ${runId}`, { runId, error: publishError });
      }
    };
    // Reaching any non-suspended terminal status means the run is done and its
    // persisted snapshot rows will never be resumed. Suspended runs keep their
    // snapshots (and owner records) so `resume()` / `recoverActiveRuns()` can
    // find them.
    const finished = totalTimeout || (status !== undefined && status !== 'suspended');
    const runInput = totalTimeout && fence ? this.#runInputs.get(fence) : undefined;
    // Captured before the error below lets the caller clean the run up.
    const runInputEntry =
      runInput && (getRunRegistryEntry(runId, this.#mastra) ?? (fence && this.#recoveredEntries.get(fence)));
    let wrote = false;
    let deadlineSave: Promise<unknown> | undefined;
    const writeTerminalState = async () => {
      wrote = true;
      if (totalTimeout && fence) fence.deadlineError = error;
      if (runInput && runInputEntry && !runInputEntry.tripwire) {
        // The run never reaches its finish step, so the output processors get their pass here, over the
        // steps that completed in time (or just the accepted request). Saves made under the claim the
        // deadline replaced are rejected; this one writes under the replacement. Saves upsert by ID.
        // Like the finish step, memory is saved before the caller sees the run end.
        this.#runInputs.delete(fence!);
        // The signals the deadline saves, chosen with the transcript. Nothing is chosen when the save fails before.
        // When the save itself fails, the turn's unsaved input and response are dropped and the close deletes these
        // signals with them, as for any failed run: back in pending they would reach a turn after the dropped one.
        let savedSignalIds: string[] = [];
        deadlineSave = (async () => {
          // A tool the deadline aborted still gets its grace window to return; wait (bounded) so its step can be saved.
          await settledOrElapsed(
            new Promise<void>(resolve => whenRunStepsSettle(runInputEntry, resolve)),
            TOOL_ABORT_GRACE_MS + TOOL_SETTLE_MARGIN_MS,
          );
          const deadlineSpan = runInputEntry.resumeAgentSpan ?? runInputEntry.agentSpan;
          const saved = deadlineMessageListState(runInputEntry, runInput.messageListState);
          if (runInput.signalsStored) savedSignalIds = transcriptSignalIds(saved.messageListState);
          await runDurableDeadlineOutputPass({
            runId,
            initData: runInput,
            ...saved,
            entry: runInputEntry,
            executionId: fence!.executionId,
            mastra: this.#mastra,
            tracingContext: deadlineSpan ? { currentSpan: deadlineSpan } : undefined,
            logger: this.#logger,
          });
        })().catch(saveError => {
          this.#logger.warn(`Failed to save run ${runId} at its total deadline`, { runId, error: saveError });
        });
        if (runInput.signalsStored) {
          // The step the deadline cut off took signals its saved state doesn't list, and steps may still take some
          // after the transcript is chosen. Only this close knows what reached memory, so the run's other endings
          // here leave the close to it.
          runInputEntry.deadlineClosesStoredSignals = true;
          deadlineSave = deadlineSave.then(() =>
            closeStoredSignalRun({
              mastra: this.#mastra,
              runId,
              input: runInput,
              deadline: true,
              // The signals the save holds are settled, and every other row the run claimed is pending again.
              state: () => ({ [CONSUMED_SIGNAL_IDS_KEY]: savedSignalIds }),
            }),
          );
        }
        // Saved before the caller sees the run end, unless the store hangs: the deadline must still surface.
        await settledOrElapsed(deadlineSave, DEADLINE_SAVE_WAIT_MS);
      }
      // A run that failed or was canceled here never reaches the finish step's close; its workers' settle would
      // close it with the state it ended with, and so does this one. A run whose start or resume threw, a
      // recovered segment and a run that workers in other processes settle (none of them passes its state) stay
      // open here: the workers' settle closes the last, and the thread's pending rows wait for the next run of the
      // others.
      const endedInput = fence && outcome.state !== undefined ? this.#runInputs.get(fence) : undefined;
      if (finished && !totalTimeout && status !== 'success' && endedInput?.signalsStored) {
        const closing = closeStoredSignalRun({
          mastra: this.#mastra,
          runId,
          input: endedInput,
          state: outcome.state,
        });
        if (closing) await closing;
      }
      // The observable deadline must not wait for snapshot I/O.
      if (error) await reportError(error);
      if (finished && (totalTimeout || !this.#engine.keepsFinishedRunHistory)) {
        await this.#hooks.deleteRunSnapshots(runId);
      }
      // Final runs no longer need abort listeners; suspended runs keep theirs for resume.
      if (finished) await releaseRemoteAbortListener(runId, this.#mastra);
      // The claim is held until the save lands (bounded), so it is not rejected as a stale write.
      if (deadlineSave) await settledOrElapsed(deadlineSave, DEADLINE_SAVE_CLAIM_HOLD_MS);
    };

    if (!fence) return writeTerminalState();
    let settlement;
    try {
      settlement = await fence.settle(writeTerminalState, totalTimeout);
    } catch (settlementError) {
      if (totalTimeout && !wrote && error) await reportError(error);
      throw settlementError;
    }
    // A deadline losing to normal completion or suspension must not publish a
    // second terminal event. Non-timeout bookkeeping failures still surface.
    if (!wrote && error && (settlement === 'orphaned' || (!totalTimeout && settlement === 'owned'))) {
      await reportError(error);
    }
  }

  async redeliverDeadlineError(entry: RunRegistryEntry, fence: ExecutionFence): Promise<boolean> {
    if (!fence.deadlineError) return false;
    if (!entry.deadlineErrorRedelivered) {
      entry.deadlineErrorRedelivered = true;
      await this.#hooks.emitError(fence.runId, fence.deadlineError, fence.generation);
    }
    return true;
  }

  /**
   * Install `abortController` on a registry entry with the run-level execution
   * budget (`modelSettings.timeout.totalMs`, #21724 parity port) composed in.
   *
   * Every durable step reads `abortSignal` off the registry, so composing here
   * bounds the whole session — every loop iteration, tool call and retry.
   * Pass-through when no budget is configured. The budget is armed per
   * execution session (stream/generate/resume), matching the main loop where
   * each session gets a fresh timer. The timer is torn down via the entry's
   * `cleanup` slot, which every settle path invokes through the run registry.
   */
  installAbortWithTotalTimeout(
    entry: RunRegistryEntry,
    abortController: AbortController,
    executionFence: ExecutionFence,
    // Releases the caller's forwarded listener once this run's total deadline
    // terminally settles it: the workflow chain can still be pending, for
    // example on the goal-store read `beginGoalActivity` performs.
    onTerminalDeadline?: () => void,
  ): void {
    entry.abortController = abortController;
    entry.deadlineErrorRedelivered = false;
    const totalTimeout = createTimeoutAbortSignal({
      parentSignal: abortController.signal,
      timeoutMs: entry.timeoutTotalMs,
      timeoutType: 'total',
      // The controller is per-session, but entry cleanup can also run on registry
      // eviction while calls holding `entry.abortSignal` are still in flight (#26126).
      // Only tear down the timer so `abort()` keeps reaching them.
      detachParentOnCleanup: false,
    });
    entry.abortSignal = totalTimeout.signal;
    if (totalTimeout.timeoutPromise) {
      void totalTimeout.timeoutPromise
        .catch(async error => {
          if (!isMastraTimeoutError(error) || error.timeoutType !== 'total' || totalTimeout.signal?.reason !== error)
            return;
          // The deadline ends the run here. Its workflow chain can still be
          // pending, so release the caller's listener at this terminal boundary
          // too instead of waiting for the chain to settle. `detach` is
          // idempotent, so a chain that settles later just detaches again.
          try {
            await this.#hooks.settleExecution(executionFence.runId, executionFence, { status: 'failed', error });
          } finally {
            onTerminalDeadline?.();
          }
        })
        .catch(error => {
          this.#logger.warn('Failed to settle durable agent at its total deadline', { error });
        });
    }
    void executionFence.whenSettled.then(() => totalTimeout.cleanup());
    const previousCleanup = entry.cleanup;
    entry.cleanup = () => {
      totalTimeout.cleanup();
      previousCleanup?.();
    };
  }

  async persistInitialInput(runId: string, workflowInput: DurableAgenticWorkflowInput): Promise<void> {
    // A crash after the input is saved but before the workflow's first checkpoint would strand a
    // stored user message that no run answers, so make the run recoverable first (#30791).
    try {
      await persistDurableRunInput(runId, workflowInput, this.#mastra, async () => {
        await this.#options.workflow().__persistRestartableStart({
          runId,
          resourceId: workflowInput.state?.resourceId,
          input: workflowInput,
          requestContext: getRunRegistryEntry(runId, this.#mastra)?.requestContext,
          // A write that rejects may still have committed, so the row counts as ours from here.
          onWrite: () => this.#restartableStarts.add(runId),
        });
      });
    } catch (error) {
      await this.discardRestartableStart(runId, workflowInput.agentId);
      throw error;
    }
  }

  /**
   * Deletes the run's restartable start row if the workflow never wrote over it. A start that
   * failed before its first checkpoint was reported to the caller, so recovery must not redo it.
   */
  async discardRestartableStart(runId: string, agentId: string): Promise<void> {
    // Only the execution that wrote the row, and only while it still owns the run: a recoverer
    // that took over restarts from this same row until its first checkpoint.
    if (!this.#restartableStarts.delete(runId)) return;
    try {
      await assertExecutionOwned({
        runId,
        agentId,
        mastra: this.#mastra,
        requestContext: getRunRegistryEntry(runId, this.#mastra)?.requestContext,
      });
      const snapshot = await this.#engine.loadRunSnapshot(runId);
      const context = snapshot?.context as Record<string, unknown> | undefined;
      if (
        snapshot?.status === 'running' &&
        snapshot.activePaths?.length === 0 &&
        context &&
        Object.keys(context).length === 1 &&
        Object.hasOwn(context, 'input')
      ) {
        await this.#hooks.deleteRunSnapshots(runId);
      }
    } catch (error) {
      this.#logger.warn(`Failed to delete the start snapshot of failed run ${runId}`, { runId, error });
    }
  }

  /**
   * Mark a resumed or recovered produced run as one whose execution other processes may hold, as a first start marks
   * a shared execution. Shutdown then detaches from the run instead of abandoning its claim: the workers keep running
   * it and write its output to the thread, as for a run this process started.
   * @param entry - The registry entry of the resume or recovery driving the run here. A resume keeps its own entry
   *   next to the global one shutdown reads, so both are marked.
   */
  detachProducedRunOnShutdown(entry: RunRegistryEntry | undefined, executionFence: ExecutionFence): void {
    const { sharedExecution } = this.#engine.prepareExecution(
      this.#mastra?.pubsub ?? this.#agent.getPubSub(),
      executionFence,
      this.#logger,
      this.#guardrailLogger,
    );
    if (!sharedExecution) return;
    for (const registered of new Set([entry, getRunRegistryEntry(executionFence.runId, this.#mastra)])) {
      if (registered) registered.eventedExecution = true;
    }
  }

  /**
   * Record on this execution's claim the thread stream its process registered. Call it before the workflow is
   * dispatched: the claim travels on every workflow event of the run, so a process that never saw the registration
   * learns the stream from it. A claim another execution of the run put on the context is left alone.
   *
   * A produced stream also names its thread and mode on the claim, so workers write it and the end helpers find it;
   * a fenced one names its thread on the claim itself as well, so workers renew the thread lease under the claim.
   * @param stream - The stream the registration (or the continued record) names, with the thread it resolved
   * @param produced - The stream's producers write it to the thread
   */
  setClaimThreadStream(
    requestContext: RequestContext | undefined,
    runId: string,
    executionFence: ExecutionFence,
    stream: { streamId: string; threadId: string; resourceId?: string } | undefined,
    produced = false,
  ): void {
    if (!requestContext || stream === undefined) return;
    const { streamId } = stream;
    const current = getExecutionClaim(requestContext, runId);
    if (current && current.executionId !== executionFence.executionId) return;
    const claim = current ?? executionFence.claim;
    // From the registration itself: a lookup by run id could find a record a later registration put there.
    const thread = produced ? stream : undefined;
    setExecutionClaim(requestContext, runId, {
      ...claim,
      threadStream: {
        streamId,
        ...(thread
          ? {
              mode: 'produced',
              threadId: thread.threadId,
              ...(thread.resourceId ? { resourceId: thread.resourceId } : {}),
            }
          : {}),
      },
      // A fenced produced run is renewed by its workers under the claim, also after a resume or recovery whose
      // starting process may be gone, and settle releases the thread lease for it. A first start gets the same
      // fields in EventedAgentExecutionEngine.beforeStart.
      ...(thread && claim.generation !== undefined
        ? { threadId: thread.threadId, ...(thread.resourceId ? { resourceId: thread.resourceId } : {}) }
        : {}),
    });
  }

  /**
   * Write the `start` part of a produced stream from the process that registered it, after its `run-registered`.
   * The registering process publishes `start` outside the execution's producer queue, so it writes the thread part
   * itself, first, as the queue does for every other part. A lost claim writes nothing, as `fencePubSub` publishes
   * nothing for it. Does nothing for a relayed stream, whose relay writes `start` from the run stream.
   *
   * The write is bounded and best-effort, like a terminal's: it runs before the dispatch, and a refused or stalled
   * write must not keep the run from starting, resuming or recovering, which would leave the stream it just
   * registered without an end. Followers that miss the part open the stream from its next one.
   */
  async publishProducedStart(
    requestContext: RequestContext | undefined,
    runId: string,
    executionFence: ExecutionFence,
    part: ChunkType<any>,
  ): Promise<void> {
    const claim = getExecutionClaim(requestContext, runId);
    const stream = producedThreadStream(claim);
    const bus = this.#agent.getPubSub();
    if (!claim || !stream || !bus || executionFence.isLost()) return;
    await boundedThreadWrite(
      () =>
        agentThreadStreamRuntime.publishProducedPart(bus, stream, {
          runId,
          streamId: stream.streamId,
          part,
          sourceId: `exec:${claim.executionId}`,
          generation: claim.generation,
        }),
      error => this.#logger.warn('Failed to write the start of a produced thread stream', { runId, error }),
    );
  }

  /**
   * Where this process writes a produced run's thread stream when it publishes one of the run's terminal events itself,
   * or `undefined` when the run's current stream is relayed or unknown here. The candidates are the claim the run's
   * entry here carries, this process's record of the stream, and the claim saved with the run's workflow snapshot.
   *
   * A process reporting an error of an execution it just dispatched or recovered knows the run's stream: the first
   * candidate it has wins. A cancel can land on a process whose entry and record describe an earlier segment, after
   * another process resumed the run into a newer stream, so `latest` reads the snapshot too and takes the claim with
   * the highest generation: ending the older stream would leave the current one open.
   * @param options.snapshot - The run's snapshot when the caller already read it
   */
  async producedRunWrite(
    runId: string,
    options: { latest?: boolean; snapshot?: WorkflowRunState | null } = {},
  ): Promise<ProducedThreadWrite | undefined> {
    // An agent whose runs can never be produced reads nothing, storage included.
    if (!this.producesThreadStream(false)) return undefined;
    const candidates: DurableExecutionClaim[] = [];
    const entry = getRunRegistryEntry(runId, this.#mastra);
    const entryClaim = getExecutionClaim(entry?.requestContext, runId);
    if (entryClaim?.threadStream) candidates.push(entryClaim);
    const pubsub = this.#agent.getPubSub();
    const streamId = agentThreadStreamRuntime.getThreadRunStreamId(runId, pubsub);
    const thread = agentThreadStreamRuntime.getThreadRunTarget(runId, pubsub);
    if (streamId !== undefined && thread && streamId !== entryClaim?.threadStream?.streamId) {
      const generation = agentThreadStreamRuntime.getThreadRunGeneration(runId, pubsub);
      candidates.push({
        executionId: entry?.executionFence?.executionId ?? runId,
        ...(generation === undefined ? {} : { generation }),
        threadStream: {
          streamId,
          ...(agentThreadStreamRuntime.isThreadRunProduced(runId, pubsub) ? { mode: 'produced' as const } : {}),
          ...thread,
        },
      });
    }
    if (options.latest || candidates.length === 0) {
      const snapshot =
        options.snapshot !== undefined
          ? options.snapshot
          : await this.#engine.loadRunSnapshot(runId).catch(() => undefined);
      const saved = snapshot?.requestContext
        ? getExecutionClaim(new RequestContext<unknown>(Object.entries(snapshot.requestContext)), runId)
        : undefined;
      if (saved?.threadStream) candidates.push(saved);
    }
    // The newest execution's stream is the one followers read; an equal or unknown generation keeps the first found.
    const current = candidates.reduce<DurableExecutionClaim | undefined>(
      (best, claim) => (best === undefined || (claim.generation ?? -1) > (best.generation ?? -1) ? claim : best),
      undefined,
    );
    return producedThreadWrite({
      runId,
      agentId: this.#agent.id,
      mastra: this.#mastra,
      agent: this.#agent,
      claim: current,
    });
  }

  /**
   * Publish a terminal run-stream event that this process sends outside the run's steps and outside settle, where
   * nothing else will end the run's stream (a failure before or instead of a dispatch, a recovered finish, the abort
   * of a canceled parked run). For a produced stream the event's thread parts go first, as the producer queue writes
   * them, and the stream's end follows. Both thread writes are bounded and only log on failure: the run-stream event
   * is this process's own caller's terminal, which it waits for whatever the thread bus does.
   * @param resolved - The thread to write to, when the caller looked it up already
   */
  async publishTerminal(
    runId: string,
    event: { type: string; runId: string; data: unknown },
    publish: () => Promise<void>,
    end: { status: 'success' | 'failed' | 'canceled' },
    resolved?: ProducedThreadWrite,
  ): Promise<void> {
    const write = resolved ?? (await this.producedRunWrite(runId));
    const stream = producedThreadStream(write?.claim);
    if (!write || !stream) return publish();
    const logFailure = (error: unknown) =>
      this.#logger.warn('Failed to write the end of a durable run to its thread', { runId, error });
    await boundedThreadWrite(() => writeProducedThreadParts(write, event), logFailure);
    // The run topic and the thread can be on different buses: followers still get the end when the run-stream event
    // is refused, and the refusal still reaches the caller, whose retry publishes it again.
    let publishFailure: { error: unknown } | undefined;
    try {
      await publish();
    } catch (error) {
      publishFailure = { error };
    }
    const failure =
      end.status === 'failed' && event.type === AgentStreamEventTypes.ERROR ? threadPartsOfEvent(event)[0] : undefined;
    await boundedThreadWrite(
      () =>
        agentThreadStreamRuntime.publishProducedEnd(write.bus, stream, {
          runId,
          streamId: stream.streamId,
          status: end.status,
          ...(failure ? { failure } : {}),
          agent: this.#agent,
          requestContext: getRunRegistryEntry(runId, this.#mastra)?.requestContext,
        }),
      logFailure,
    );
    if (publishFailure) throw publishFailure.error;
  }

  /**
   * Publishes the abort of a parked run this process canceled, ending a produced stream as canceled: nothing settles a
   * parked run once storage canceled it. The stream is the newest one the run's claims name (see
   * {@link producedRunWrite}), since another process may have resumed the run into a newer stream.
   * @param write - The thread to write to when the caller read it before deleting the run's snapshot
   */
  canceledRunTerminal(runId: string, write?: ProducedThreadWrite): TerminalPublishWrapper {
    return async (publish, event) => {
      const target = write ?? (await this.producedRunWrite(runId, { latest: true }));
      if (!target) return publish();
      return this.publishTerminal(runId, event, publish, { status: 'canceled' }, target);
    };
  }

  /**
   * Whether a thread stream this agent registers is written by the run's producers rather than relayed by this
   * process. Producers write their output to the thread themselves only when the run executes on the evented engine
   * and the thread is on Mastra's own pubsub, which reaches other processes: then followers keep receiving the run
   * after the process that started it is gone. A run whose call or resume replaced the output processors stays relayed, because
   * only this process holds those processors and its reader applies them to every chunk.
   * @param callOutputProcessors - The run's call, or the resume registering the stream, passed its own `outputProcessors`
   */
  producesThreadStream(callOutputProcessors: boolean): boolean {
    if (callOutputProcessors) return false;
    if (this.#engine.resolveWorkflowEngine(this.#logger) !== 'evented') return false;
    const runBus = this.#mastra?.pubsub;
    const threadBus = this.#agent.getPubSub();
    // Workers renew and release the thread lease on Mastra's pubsub, so the thread must be registered on that same
    // bus: an agent with a pubsub of its own may lease on another backend, and stays relayed. Compared unwrapped, as
    // Mastra wraps the bus it is given, which an agent may also be given.
    return !!runBus && !!threadBus && threadBus.__rawBus() === runBus.__rawBus() && reachesOtherProcesses(runBus);
  }
}
