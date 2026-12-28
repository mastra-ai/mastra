import type { MessageList } from '@mastra/core/agent';
import type { MemoryRunState } from '@mastra/core/memory';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { ProcessorContext, ProcessorStreamWriter } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ObservationalMemoryRecord } from '@mastra/core/storage';

import { omDebug } from '../debug';
import { getObservableMessages } from '../message-utils';
import type { ObservationalMemory } from '../observational-memory';
import type { MemoryContextProvider } from '../processor';
import { idsMarkedForResave, withMessagesMarkedForResave } from '../resave-counted-messages';
import type { ObservationModelContext } from '../types';

import { loadMemoryContextMessages } from './load-memory-context';
import { selectSafeBufferPrefix } from './safe-buffer-prefix';
import { ObservationStep } from './step';
import type { ObservationTurnHooks, TurnContext, TurnResult } from './types';

/**
 * Represents a single turn in the agent conversation — one user message → agent response cycle.
 *
 * The turn manages record caching, context loading, and step lifecycle.
 * Create via `om.beginTurn(...)`, then call `start()` to load context,
 * `step(n)` to create steps, and `end()` to finalize.
 *
 * @example
 * ```ts
 * const turn = om.beginTurn({ threadId, resourceId, messageList });
 * await turn.start(memory);
 *
 * const step0 = turn.step(0);
 * const ctx = await step0.prepare();
 * // ... agent generates ...
 *
 * const step1 = turn.step(1);  // finalizes step 0
 * const ctx1 = await step1.prepare();
 * // ... agent generates ...
 *
 * await turn.end();  // finalizes last step, cleanup
 * ```
 */
export class ObservationTurn {
  private _record?: ObservationalMemoryRecord;
  private _context?: TurnContext;
  private _currentStep?: ObservationStep;
  private _started = false;
  private _ended = false;

  /** Generation count at turn start — used to detect if reflection happened during the turn. */
  private _generationCountAtStart = -1;

  /**
   * Fingerprints of the non-marker parts each message had when a step last drained it. A message
   * is unread step output only if it gained a part the model has not seen — including a tool result
   * merged in place into an existing tool-invocation part — not when it only gained OM markers.
   * @internal
   */
  drainedPartKeys = new Map<string, Set<string>>();

  /**
   * Observed messages post-observation cleanup kept in the prompt to honour the retention floor,
   * with the record's `lastObservedAt` at that time. Later steps keep them until something new is
   * observed; until then the observed cursor would otherwise remove them.
   * @internal
   */
  floorRetained?: { ids: string[]; lastObservedAt?: number };

  /** Memory context provider — set via start(). Used by steps for beforeBuffer persistence. */
  memory?: MemoryContextProvider;

  /** Optional stream writer for emitting markers. */
  writer?: ProcessorStreamWriter;

  /** Optional request context for observation calls. */
  requestContext?: RequestContext;

  /** Optional observability context for nested OM spans. */
  observabilityContext?: ObservabilityContext;

  /** Optional agent that owns this processor turn. */
  agent?: ProcessorContext['agent'];

  /** Optional signal sender for processor-originated notifications. */
  sendSignal?: (
    signal: Parameters<NonNullable<ProcessorContext['sendSignal']>>[0],
  ) => ReturnType<NonNullable<ProcessorContext['sendSignal']>>;

  /** Optional state signal sender for processor-originated snapshots. */
  sendStateSignal?: ProcessorContext['sendStateSignal'];

  /** Current actor model for this step. Updated by the processor before prepare(). */
  actorModelContext?: ObservationModelContext;

  /** The active assistant response message ID for this step. Updated by the processor before prepare(). */
  responseMessageId?: string;

  /** Processor-provided hooks for turn/step lifecycle integration. */
  readonly hooks: ObservationTurnHooks;

  /** The current call's abort signal. A durable resume continues the turn under a new call, so the processor updates it before each step. */
  abortSignal?: AbortSignal;

  constructor(opts: {
    abortSignal?: AbortSignal;
    om: ObservationalMemory;
    threadId: string;
    resourceId?: string;
    messageList: MessageList;
    agent?: ProcessorContext['agent'];
    sendSignal?: ProcessorContext['sendSignal'];
    sendStateSignal?: ProcessorContext['sendStateSignal'];
    requestContext?: RequestContext;
    observabilityContext?: ObservabilityContext;
    hooks?: ObservationTurnHooks;
  }) {
    this.abortSignal = opts.abortSignal;
    this.om = opts.om;
    this.threadId = opts.threadId;
    this.resourceId = opts.resourceId;
    this.messageList = opts.messageList;
    this.agent = opts.agent;
    this.sendSignal = opts.sendSignal;
    this.sendStateSignal = opts.sendStateSignal;
    this.requestContext = opts.requestContext;
    this.observabilityContext = opts.observabilityContext;
    this.hooks = opts.hooks ?? {};
  }

  readonly om: ObservationalMemory;
  readonly threadId: string;
  readonly resourceId: string | undefined;
  readonly messageList: MessageList;

  /** The current cached record. Refreshed after mutations (activate/observe/reflect). */
  get record(): ObservationalMemoryRecord {
    if (!this._record) throw new Error('Turn not started — call start() first');
    return this._record;
  }

  /** The context loaded during start(). */
  get context(): TurnContext {
    if (!this._context) throw new Error('Turn not started — call start() first');
    return this._context;
  }

  /** Whether the turn has been ended and can no longer accept steps. */
  get ended(): boolean {
    return this._ended;
  }

  /** The current step, if one exists. */
  get currentStep(): ObservationStep | undefined {
    return this._currentStep;
  }

  addHooks(hooks?: ObservationTurnHooks): void {
    if (!hooks) return;
    Object.assign(this.hooks, hooks);
  }

  /**
   * Load context and cache the record. Call once at the start of the turn.
   *
   * If a MemoryContextProvider is passed, loads historical messages and adds
   * them to the MessageList. Without a provider, only fetches/caches the record.
   */
  async start(memory?: MemoryContextProvider, runState?: MemoryRunState): Promise<TurnContext> {
    if (this._started) throw new Error('Turn already started');
    this._started = true;

    // A client may resend older history alongside the new input, in any order.
    let newestInput: number | undefined;
    for (const message of this.messageList.get.input.db()) {
      const time = message.createdAt?.getTime();
      if (Number.isFinite(time) && (newestInput === undefined || time > newestInput)) newestInput = time;
    }
    this._record = await this.om.getOrCreateRecord(this.threadId, this.resourceId, newestInput);
    runState?.set(`observational-memory:record:${this.threadId}:${this.resourceId ?? ''}`, this._record);
    this._generationCountAtStart = this._record.generationCount;
    this.memory = memory;

    if (memory) {
      const ctx = await loadMemoryContextMessages({
        memory,
        messageList: this.messageList,
        threadId: this.threadId,
        resourceId: this.resourceId,
        runState,
      });

      this._context = {
        messages: ctx.messages,
        systemMessage: ctx.systemMessage,
        continuation: ctx.continuationMessage,
        otherThreadsContext: ctx.otherThreadsContext,
        record: this._record,
      };
    } else {
      this._context = {
        messages: [],
        systemMessage: undefined,
        continuation: undefined,
        otherThreadsContext: undefined,
        record: this._record,
      };
    }

    return this._context;
  }

  /** Replace the cached turn record with a specific instance. */
  setRecord(record: ObservationalMemoryRecord): void {
    this._record = record;
    if (this._context) {
      this._context.record = record;
    }
  }

  /** Patch the cached turn record with merged fields. */
  patchRecord(patch: Partial<ObservationalMemoryRecord>): void {
    this.setRecord({ ...this.record, ...patch });
  }

  /**
   * Create a step handle. If a previous step exists, it is finalized
   * (its output messages will be saved at the start of the new step's prepare()).
   */
  step(stepNumber: number): ObservationStep {
    if (!this._started) throw new Error('Turn not started — call start() first');
    if (this._ended) throw new Error('Turn already ended');

    this._currentStep = new ObservationStep(this, stepNumber);
    return this._currentStep;
  }

  /**
   * Finalize the turn: save any remaining messages and return the current cached record.
   *
   * When async observation buffering is enabled and there are unobserved messages,
   * a background buffer operation is kicked off so that observations are computed
   * proactively while the agent is idle, rather than waiting for the next turn.
   * The returned record does not wait for that background buffering pass to finish.
   */
  async end(messageList: MessageList = this.messageList): Promise<TurnResult> {
    if (this._ended) throw new Error('Turn already ended');
    this._ended = true;

    // Save any unsaved messages from the last step
    const unsavedInput = messageList.get.input.db();
    const unsavedOutput = messageList.get.response.db();
    // Stored messages whose token counts changed go back with them.
    const unsavedMessages = withMessagesMarkedForResave(messageList, [...unsavedInput, ...unsavedOutput]);
    if (unsavedMessages.length > 0) {
      await this.om.persistMessages(
        unsavedMessages,
        this.threadId,
        this.resourceId,
        idsMarkedForResave(messageList, [...unsavedInput, ...unsavedOutput]),
        unsavedOutput.map(message => message.id),
      );
    }

    // When the agent goes idle, start buffering any unobserved messages in the background.
    // This ensures messages accumulated during the turn are observed proactively
    // rather than waiting for the next turn's step.prepare() to trigger buffering.
    const asyncObservationEnabled = this.om.buffering.isAsyncObservationEnabled();
    const bufferOnIdle = this.om.getObservationConfig().bufferOnIdle;
    if (!this.abortSignal?.aborted && asyncObservationEnabled && bufferOnIdle) {
      const allMessages = getObservableMessages(messageList);
      const record = this._record!;
      const unobservedMessages = this.om.getUnobservedMessages(allMessages, record, {
        fallbackCursor: await this.om.getBoundaryCursor(record, allMessages),
      });
      // Buffer only the safe prefix before a tool call still pending on the newest
      // message; defer when the cut before it is unsafe (see selectSafeBufferPrefix).
      const idleMessages = selectSafeBufferPrefix(unobservedMessages);
      if (idleMessages.length > 0) {
        void this.om.trackBackgroundWork(
          this.om
            .buffer({
              threadId: this.threadId,
              resourceId: this.resourceId,
              messages: idleMessages,
              record,
              writer: this.writer,
              agent: this.agent,
              sendSignal: this.sendSignal,
              sendStateSignal: this.sendStateSignal,
              requestContext: this.requestContext,
              currentModel: this.actorModelContext,
              observabilityContext: this.observabilityContext,
              skipMinimumTokenCheck: true,
            })
            .catch((err: Error) => {
              omDebug(`[OM:turn.end] idle buffer failed: ${err?.message}`);
            }),
          { threadId: this.threadId, resourceId: this.resourceId },
        );
      }
    }

    return { record: this._record! };
  }

  /**
   * Refresh the cached record from storage. Called internally after mutations.
   * @internal
   */
  async refreshRecord(): Promise<void> {
    this.setRecord(await this.om.getOrCreateRecord(this.threadId, this.resourceId));
  }

  /**
   * Refresh cross-thread context for resource scope. Called per-step.
   * @internal
   */
  async refreshOtherThreadsContext(): Promise<string | undefined> {
    if (this.om.scope === 'resource' && this.resourceId) {
      const otherThreadsContext = await this.om.getOtherThreadsContext(this.resourceId!, this.threadId);
      if (this._context) {
        this._context.otherThreadsContext = otherThreadsContext;
      }
      return otherThreadsContext;
    }
    return this._context?.otherThreadsContext;
  }

  /**
   * Serialize to a minimal, acyclic snapshot of the turn's identity and lifecycle.
   *
   * `ObservationTurn` is a request-scoped runtime orchestration object: it holds live
   * references (the `ObservationalMemory` engine, the `MessageList`, the stream writer, the
   * memory provider, lifecycle hooks) and a back-reference to its current `ObservationStep`,
   * which points back at the turn — a cycle. None of that is persistable state. The turn is
   * stashed in the shared processor-state map (`state.__omTurn`) only so the input and output
   * OM processor instances can reach the *live* object within a single request; that map is
   * also threaded into processor workflows, whose snapshots the storage layer serializes with
   * `JSON.stringify`. Without this projection, that serialization throws "Converting circular
   * structure to JSON" via `_currentStep` <-> `turn`.
   *
   * The projection is lossless: the dropped fields are live runtime objects that cannot and
   * should not round-trip through storage, and OM never reads the turn back from a snapshot —
   * it always reads the live `__omTurn` from the in-memory map and re-establishes a fresh turn
   * when a deserialized `MessageList` no longer matches (see the processor's turn handling).
   */
  toJSON() {
    return {
      threadId: this.threadId,
      resourceId: this.resourceId,
      started: this._started,
      ended: this._ended,
      currentStepNumber: this._currentStep?.stepNumber,
    };
  }
}
