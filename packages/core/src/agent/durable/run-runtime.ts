import { MastraError, ErrorDomain, ErrorCategory } from '../../error';
import type { PubSub } from '../../events/pubsub';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import type { RequestContext } from '../../request-context';
import type { MemoryStorage, WorkflowsStorage } from '../../storage';
import { ChunkFrom } from '../../stream';
import type { ToolCallChunk } from '../../stream/types';
import type { WorkflowRunState } from '../../workflows/types';
import type { Agent } from '../agent';
import type { AgentStreamBus } from '../streams/bus';
import { AGENT_STREAM_TOPIC } from '../streams/constants';
import { AgentStreamEventTypes, DurableStepIds } from './constants';
import type { DefaultAgentExecutionEngine } from './execution-engine';
import type { ExecutionFence, UntrackedRunLiveness } from './execution-fence';
import {
  DurableExecutionFenceError,
  EXECUTION_UNVERIFIED_ERROR_ID,
  executionLeaseKey,
  readRunGeneration,
  resolveLeaseProvider,
  supportsRunFencing,
} from './execution-fence';
import { getExecutionStreamOwner } from './execution-stream-publisher';
import { getRunRegistryEntry } from './run-registry';
import type { ExtendedRunRegistry } from './run-registry';
import { createRunGenerationFilter, emitAbortEvent } from './stream-adapter';
import type { DurableStreamAdapterOptions } from './stream-adapter';
import type { AgentStreamEvent, DurableAgenticWorkflowInput, RunRegistryEntry } from './types';
import { hydrateMessageListState, loadMessageListStateForResume } from './workflows/shared/message-list-state';

/**
 * What a durable run reads from its agent. The agent also owns the run's stream
 * publisher (see `getExecutionStreamOwner`), so the runtime hands the same object on.
 */
export type DurableRunAgent = Pick<
  Agent,
  'id' | 'name' | 'getPubSub' | 'getMemory' | '__getStreamBus' | '__getRunOwner' | '__usesSharedRunLog'
>;

export interface DurableRunRuntimeOptions {
  agent: DurableRunAgent;
  /** The agent's local run registry. */
  registry: ExtendedRunRegistry;
  getMastra: () => Mastra | undefined;
  engine: () => DefaultAgentExecutionEngine;
  streamBus: () => AgentStreamBus;
  logger: () => IMastraLogger;
  guardrailLogger: () => IMastraLogger;
}

/**
 * Bookkeeping of the durable runs one agent instance drives in this process:
 * execution claims, stream segments, reader and topic ownership, replay
 * floors, and the history a resumed or recovered run reloads.
 *
 * Settlement stays on the agent: its protected hooks (`emitError`,
 * `settleExecution`, `deleteRunSnapshots`, `fenceRunPubSub`) are part of the
 * agent's subclass contract.
 */
export class DurableRunRuntime {
  readonly #agent: DurableRunAgent;
  readonly #registry: ExtendedRunRegistry;
  readonly #options: DurableRunRuntimeOptions;
  /** The stream segment that currently owns each run's shared state. */
  readonly #segmentOwner = new Map<string, symbol>();
  /** Fences whose reader could not verify terminal ownership; they leave the run's topics alone. */
  readonly #unverifiedReaderFences = new WeakSet<ExecutionFence>();
  /** Canceled parked runs whose abort terminal this process already published. */
  readonly #canceledRunTerminals = new Set<string>();

  constructor(options: DurableRunRuntimeOptions) {
    this.#options = options;
    this.#agent = options.agent;
    this.#registry = options.registry;
  }

  get #mastra() {
    return this.#options.getMastra();
  }

  get #engine() {
    return this.#options.engine();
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
   */
  async announceCanceledRun(runId: string, pubsub: PubSub): Promise<void> {
    try {
      await this.publishCanceledRunTerminal(runId, pubsub);
    } catch (error) {
      this.#mastra?.getLogger?.()?.warn?.(`Failed to publish the abort of canceled run ${runId}`, { runId, error });
    }
  }

  /**
   * Publish the abort terminal of a canceled run once per process. Reserved before the
   * publish, so concurrent callers publish once; released if the publish fails, so the
   * next caller retries it.
   */
  async publishCanceledRunTerminal(runId: string, pubsub: PubSub): Promise<void> {
    if (this.#canceledRunTerminals.has(runId)) return;
    this.#canceledRunTerminals.add(runId);
    if (this.#canceledRunTerminals.size > 1000) {
      this.#canceledRunTerminals.delete(this.#canceledRunTerminals.values().next().value!);
    }
    try {
      await emitAbortEvent(pubsub, runId, { steps: [], text: '' });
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
    if (this.#registry.get(runId) === entry) this.#registry.cleanup(runId);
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
          if (getRunRegistryEntry(runId, this.#mastra) || this.#registry.get(runId)) return false;
          if (await resolveLeaseProvider(pubsub).getLeaseOwner(executionLeaseKey(this.#agent.id, runId))) {
            return false;
          }
          if (workflowsStore) {
            for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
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
}
