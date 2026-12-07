import type { Agent } from '../agent';
import type { SpanChunk } from '../agent/message-list/message-part-spans';
import { isSpanChunk, MessagePartSpans } from '../agent/message-list/message-part-spans';
import type {
  MastraDBMessage,
  MastraMessagePart,
  MastraProviderMetadata,
  MastraToolInvocationPart,
} from '../agent/message-list/state/types';
import { AgentThreadLeaseLostError, agentThreadStreamRuntime } from '../agent/thread-stream-runtime';
import type { AgentThreadSubscription } from '../agent/types';
import { getErrorFromUnknown, MastraError } from '../error';
import { isLeaseProvider } from '../events/pubsub';
import { reachesOtherProcesses } from '../events/reach';
import { describeNonSuccessFinishReason } from '../loop/shared/non-success-finish-reason';
import { omEventFromChunk } from '../memory/om-events';
import type { RequestContext } from '../request-context';
import type { GoalEvaluationPayload, IsTaskCompletePayload } from '../stream/types';
import { getTransformedToolPayload, hasTransformedToolPayload } from '../tools/payload-transform';
import type { PendingSuspension, Session, SessionMachinery } from './session';
import {
  ABORTED_BY_USER_REASON,
  SOURCE_APPROVAL_CALLS_KEY,
  SUSPENDED_RUN_AGENT_KEY,
  SUSPENDED_RUN_MEMORY_KEY,
} from './session';
import { describeServerSideFallback, getDisplayTransform, toStepTokenUsage } from './stream-content';
import { isToolResultError } from './tool-result';
import { createEmptyTokenUsage } from './types';
import type { ActiveSubagentState, AgentControllerEvent, TokenUsage } from './types';

/**
 * The transient state of a single in-flight agent stream: the assistant message
 * being assembled, content indices for streaming deltas, and suspend/terminal
 * flags. One per run; recreated per run within a subscribed thread stream.
 */
type StreamDataPart = MastraMessagePart & { type: `data-${string}`; data: unknown };
type StreamChunkPayload = Record<string, unknown>;
type StreamChunkBase<TType extends string> = {
  type: TType;
  runId?: string | null;
  metadata?: unknown;
};
type StreamPayloadChunk<TType extends string> = StreamChunkBase<TType> & { payload?: unknown };
type StreamObjectChunk<TType extends string> = StreamChunkBase<TType> & { object?: unknown };
type StreamDataChunk<TType extends `data-${string}`> = StreamChunkBase<TType> & { data?: unknown };
type StreamIgnoredChunk =
  | StreamPayloadChunk<'start'>
  | StreamPayloadChunk<'thread-history'>
  | StreamPayloadChunk<'abort'>
  | StreamPayloadChunk<'response-metadata'>
  | StreamPayloadChunk<'reasoning-signature'>
  | StreamPayloadChunk<'source'>
  | StreamPayloadChunk<'file'>
  | StreamPayloadChunk<'reasoning-file'>
  | StreamPayloadChunk<'custom'>
  | StreamPayloadChunk<'raw'>
  | StreamPayloadChunk<'step-start'>
  | StreamPayloadChunk<'tool-output'>
  | StreamPayloadChunk<'tool-call-resumed'>
  | StreamPayloadChunk<'step-output'>
  | StreamPayloadChunk<'watch'>
  | StreamPayloadChunk<'background-task-started'>
  | StreamPayloadChunk<'background-task-completed'>
  | StreamPayloadChunk<'background-task-failed'>
  | StreamPayloadChunk<'background-task-progress'>
  | StreamPayloadChunk<'background-task-running'>
  | StreamPayloadChunk<'background-task-cancelled'>
  | StreamPayloadChunk<'background-task-output'>
  | StreamPayloadChunk<'background-task-suspended'>
  | StreamPayloadChunk<'background-task-resumed'>
  | StreamObjectChunk<'object'>
  | StreamObjectChunk<'object-result'>;
type StreamChunk =
  | StreamIgnoredChunk
  | SpanChunk
  | StreamPayloadChunk<'tool-call-input-streaming-start'>
  | StreamPayloadChunk<'tool-call-delta'>
  | StreamPayloadChunk<'tool-call-input-streaming-end'>
  | StreamPayloadChunk<'tool-call'>
  | StreamPayloadChunk<'tool-result'>
  | StreamPayloadChunk<'tool-error'>
  | StreamPayloadChunk<'tool-output-denied'>
  | StreamPayloadChunk<'tool-call-approval'>
  | StreamPayloadChunk<'tool-call-suspended'>
  | StreamPayloadChunk<'error'>
  | StreamPayloadChunk<'tripwire'>
  | StreamPayloadChunk<'step-finish'>
  | StreamPayloadChunk<'finish'>
  | StreamPayloadChunk<'goal'>
  | StreamPayloadChunk<'is-task-complete'>
  | StreamDataChunk<'data-om-status'>
  | StreamDataChunk<'data-om-observation-start'>
  | StreamDataChunk<'data-om-observation-end'>
  | StreamDataChunk<'data-om-observation-failed'>
  | StreamDataChunk<'data-om-buffering-start'>
  | StreamDataChunk<'data-om-buffering-end'>
  | StreamDataChunk<'data-om-buffering-failed'>
  | StreamDataChunk<'data-signal'>
  | StreamDataChunk<'data-user-message'>
  | StreamDataChunk<'data-system-reminder'>
  | StreamDataChunk<'data-om-activation'>
  | StreamDataChunk<'data-om-thread-update'>
  | StreamDataChunk<'data-mastracode-tool-progress'>
  | StreamDataChunk<'data-mastracode-model-fallback'>
  | StreamDataChunk<'data-sandbox-stdout'>
  | StreamDataChunk<'data-sandbox-stderr'>
  | StreamDataChunk<'data-sandbox-exit'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isProviderMetadata(value: unknown): value is MastraProviderMetadata {
  return isRecord(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function getBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function getPayload(chunk: StreamChunk): StreamChunkPayload {
  return 'payload' in chunk ? (getRecord(chunk.payload) ?? {}) : {};
}

function getDataRecord(chunk: StreamChunk): Record<string, unknown> | undefined {
  return 'data' in chunk ? getRecord(chunk.data) : undefined;
}

function isTaskCompletePayload(value: unknown): value is IsTaskCompletePayload {
  const record = getRecord(value);
  return Boolean(record && typeof record.passed === 'boolean' && Array.isArray(record.results));
}

function isGoalEvaluationPayload(value: unknown): value is GoalEvaluationPayload {
  const record = getRecord(value);
  return Boolean(
    record &&
    typeof record.objective === 'string' &&
    typeof record.iteration === 'number' &&
    typeof record.maxRuns === 'number' &&
    typeof record.passed === 'boolean' &&
    (record.status === 'active' || record.status === 'paused' || record.status === 'done') &&
    Array.isArray(record.results) &&
    typeof record.duration === 'number' &&
    typeof record.timedOut === 'boolean' &&
    typeof record.maxRunsReached === 'boolean' &&
    typeof record.suppressFeedback === 'boolean',
  );
}

function getOperationType(value: unknown): 'observation' | 'reflection' {
  return value === 'reflection' ? 'reflection' : 'observation';
}

function formatToolProgressOutput(progress: unknown): string {
  if (typeof progress === 'string') return progress.endsWith('\n') ? progress : `${progress}\n`;
  if (typeof progress !== 'object' || progress === null) return `${String(progress)}\n`;

  const record = progress as { status?: unknown; detail?: unknown };
  const parts = [record.status, record.detail].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return parts.length > 0 ? `${parts.join(': ')}\n` : `${JSON.stringify(progress)}\n`;
}

const ABORT_STREAM_GRACE_MS = 5_000;

/** How long a session waits for another process to save a run it parked, before offering the parked call. */
const STORED_CALL_WAIT_MS = 10_000;
const STORED_CALL_POLL_MS = 100;
/** How often a call offered for a run another process holds checks whether it was answered there. */
const ANSWERED_ELSEWHERE_POLL_MS = 1_000;

/** `agent_end.abortReason` when an observational-memory failure stopped the run. */
const MEMORY_FAILURE_ABORT_REASON = 'memory-failure';
const abortBailed = Symbol('abort-bailed');

/**
 * Resolves `graceMs` after an abort is requested for the session's run, but
 * only while that abort is still pending. Raced against the chunk-consuming
 * loop: a hung upstream await (e.g. a model call that never settles) ignores
 * the abort signal and would otherwise leave the loop suspended forever with
 * the session stuck in `running` — the only recovery being a server restart.
 *
 * The deadline is scoped to the abort request that armed it: if the aborted
 * run settles on its own during the grace (terminal chunk → `run.reset()`,
 * observed via teardown), the deadline re-arms for the next abort instead of
 * firing. A persistent consumer (subscribed thread stream) outlives many runs,
 * and a stale deadline must never bail a follow-up run. `guard` cancels the
 * deadline once the consuming loop settles (the value still resolves, but the
 * race is already won).
 */
async function abortDeadline(run: Session['run'], guard: AbortSignal, graceMs: number): Promise<typeof abortBailed> {
  while (!guard.aborted) {
    await run.waitForAbortRequest(guard);
    if (guard.aborted) break;
    if (!run.isAbortRequested()) continue;
    const graceExpired = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(true), graceMs);
      void run.waitForTeardown(guard).then(() => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (graceExpired && run.isAbortRequested()) break;
  }
  return abortBailed;
}

type StreamState = {
  resourceId: string;
  threadId?: string;
  currentMessage: MastraDBMessage;
  lastFinishedMessage?: MastraDBMessage;
  messageStarted: boolean;
  isSuspended: boolean;
  spans: MessagePartSpans;
  announcedTextSpans: Set<string>;
  announcedReasoningSpans: Set<string>;
  messageIdObserved: boolean;
  toolPartById: Map<string, number>;
  /** Response ids offered by `step-start` — an id binds to at most one display message. */
  offeredResponseIds: Set<string>;
  completedToolPrelude: boolean;
  /** Model-fallback parts saved under the next response's id, held until its `step-start` binds that id. */
  pendingModelFallbackParts: MastraMessagePart[];
  /**
   * Set when a stream ends on a non-success finish reason (e.g. `content-filter`,
   * `error`, `length`). Carries the user-facing message so the run finalizes
   * into an explicit terminal error state instead of silently completing.
   */
  terminalError?: string;
  terminalFinishReason?: string;
};

/**
 * The per-session agent run engine: it consumes an agent's event stream, folds
 * each chunk into the session's display messages and token usage, drives tool
 * approval/suspension, and finalizes the run. In the multi-user host the run
 * loop, run state, and thread stream are per-session and cannot be shared, so
 * they live on the Session — this engine is owned by exactly one Session.
 *
 * It reaches the host only through the narrow {@link SessionMachinery} it is
 * constructed with (resolve the agent, build run/stream options, persist usage,
 * drive tool approval/resume, drain follow-ups). It never reaches back into the
 * AgentController or another session: all per-run state is read and written on its own
 * {@link Session}.
 */
export class SessionRunEngine {
  readonly #session: Session;
  readonly #machinery: SessionMachinery;

  constructor(session: Session, machinery: SessionMachinery) {
    this.#session = session;
    this.#machinery = machinery;
  }

  private createEmptyAssistantMessage(threadId?: string): MastraDBMessage {
    return {
      id: this.#machinery.generateId(),
      ...(threadId ? { threadId } : {}),
      role: 'assistant',
      content: { format: 2, parts: [] },
      createdAt: new Date(),
    };
  }

  /**
   * Build a DB-native signal message from a streamed `data-signal` /
   * `data-user-message` / `data-system-reminder` chunk. The raw data-part is
   * carried verbatim on `content.parts` and the signal identity is preserved on
   * `content.metadata.signal` so consumers read the native shape (no flattening).
   */
  private createSignalMessage(partType: `data-${string}`, payload: Record<string, unknown>): MastraDBMessage {
    const part: StreamDataPart = { type: partType, data: payload };
    const signalId = typeof payload.id === 'string' ? payload.id : this.#machinery.generateId();
    const createdAt =
      typeof payload.createdAt === 'string' && !Number.isNaN(Date.parse(payload.createdAt))
        ? new Date(payload.createdAt)
        : new Date();
    return {
      id: signalId,
      role: 'signal',
      content: {
        format: 2,
        parts: [part],
        metadata: { signal: payload },
      },
      createdAt,
    };
  }

  private hasCurrentMessageContent(state: StreamState): boolean {
    return state.currentMessage.content.parts.length > 0;
  }

  private isCurrentMessageObserved(state: StreamState): boolean {
    return this.hasCurrentMessageContent(state) || state.messageIdObserved;
  }

  private setStopReason(message: MastraDBMessage, stopReason: string, force = false): void {
    message.content.metadata ??= {};
    const metadata = message.content.metadata;
    if (force) {
      metadata.stopReason = stopReason;
    } else {
      metadata.stopReason ??= stopReason;
    }
  }

  private setErrorMessage(message: MastraDBMessage, errorMessage: string): void {
    message.content.metadata ??= {};
    message.content.metadata.errorMessage = errorMessage;
  }

  private stampResponseModel(message: MastraDBMessage, stepStart: StreamChunkPayload): void {
    const modelId = getString(stepStart.modelId);
    if (!modelId) return;
    const provider = getString(stepStart.provider);
    message.content.metadata = { ...message.content.metadata, modelId, ...(provider ? { provider } : {}) };
  }

  private startCurrentMessage(state: StreamState): boolean {
    if (state.messageStarted) return false;
    this.#session.emit({ type: 'message_start', message: structuredClone(state.currentMessage) });
    state.messageStarted = true;
    return true;
  }

  private emitMessagePart(state: StreamState, index: number): void {
    if (this.startCurrentMessage(state)) return;
    const part = state.currentMessage.content.parts[index];
    if (!part) return;
    this.#session.emit({
      type: 'message_update',
      id: state.currentMessage.id,
      event: { type: 'part', index, part: structuredClone(part) },
    });
  }

  private emitInitialPart(state: StreamState, index: number, part: MastraMessagePart): void {
    if (!state.messageStarted) {
      const message = structuredClone(state.currentMessage);
      message.content.parts[index] = part;
      state.messageIdObserved = true;
      this.#session.emit({ type: 'message_start', message });
      state.messageStarted = true;
      return;
    }

    this.#session.emit({
      type: 'message_update',
      id: state.currentMessage.id,
      event: { type: 'part', index, part },
    });
  }

  private finishCurrentMessage(state: StreamState): void {
    if (!state.messageStarted) return;
    this.#session.emit({ type: 'message_end', id: state.currentMessage.id });
    state.messageStarted = false;
  }

  private finishCurrentMessageAndRotate(state: StreamState): void {
    if (!this.isCurrentMessageObserved(state)) return;
    this.setStopReason(state.currentMessage, 'complete');
    this.finishCurrentMessage(state);
    state.lastFinishedMessage = state.currentMessage;
    state.currentMessage = this.createEmptyAssistantMessage(state.threadId);
    state.spans.clear();
    state.announcedTextSpans.clear();
    state.announcedReasoningSpans.clear();
    state.messageIdObserved = false;
    state.toolPartById.clear();
    state.completedToolPrelude = false;
  }

  private emitPendingModelFallbacks(state: StreamState): void {
    for (const part of state.pendingModelFallbackParts.splice(0)) {
      const index = state.currentMessage.content.parts.push(part) - 1;
      this.emitMessagePart(state, index);
    }
  }

  createStreamState(
    threadId = this.#session.thread.getId() ?? undefined,
    resourceId = this.#session.identity.getResourceId(),
  ): StreamState {
    return {
      resourceId,
      threadId,
      currentMessage: this.createEmptyAssistantMessage(threadId),
      messageStarted: false,
      isSuspended: false,
      spans: new MessagePartSpans({ providerMetadata: false }),
      announcedTextSpans: new Set(),
      announcedReasoningSpans: new Set(),
      messageIdObserved: false,
      toolPartById: new Map<string, number>(),
      offeredResponseIds: new Set<string>(),
      completedToolPrelude: false,
      pendingModelFallbackParts: [],
    };
  }

  /**
   * Fold a `tool-result`/`tool-error` chunk into the invocation part and
   * notify — an errored tool must reach a terminal state or clients spin forever.
   */
  private applyToolOutcome(
    state: StreamState,
    outcome: {
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError: boolean;
      providerMetadata?: MastraProviderMetadata;
    },
  ): void {
    const { toolCallId, toolName, result, isError, providerMetadata } = outcome;
    const toolIndex = state.toolPartById.get(toolCallId);
    const existing = toolIndex !== undefined ? state.currentMessage.content.parts[toolIndex] : undefined;
    const partIndex = toolIndex ?? state.currentMessage.content.parts.length;
    if (existing && existing.type === 'tool-invocation') {
      existing.toolInvocation = Object.assign(existing.toolInvocation, {
        state: 'result' as const,
        result,
        isError,
      });
      if (providerMetadata) {
        existing.providerMetadata = providerMetadata;
      }
    } else {
      const toolInvocationPart: MastraToolInvocationPart = {
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId,
          toolName,
          args: {},
          result,
          isError,
        },
      };
      if (providerMetadata) {
        toolInvocationPart.providerMetadata = providerMetadata;
      }
      state.currentMessage.content.parts.push(toolInvocationPart);
      state.toolPartById.set(toolCallId, partIndex);
    }
    this.emitMessagePart(state, partIndex);
    // The built-in subagent tool emits its own `subagent_end`; only close `agent-<key>` delegations here.
    if (toolName.startsWith('agent-')) {
      const subagent = this.#session.displayState.get().activeSubagents.get(toolCallId);
      if (subagent) {
        this.endDelegatedSubagent(toolCallId, subagent, result, isError);
      }
    }
    this.#session.emit({
      type: 'tool_end',
      threadId: state.threadId,
      toolCallId,
      result,
      isError,
      ...(providerMetadata ? { providerMetadata } : {}),
    });
  }

  /** Open an `agent-<key>` delegation in `activeSubagents`, taking its task from the tool call's prompt. */
  private startDelegatedSubagent(state: StreamState, toolCallId: string, toolName: string): void {
    const toolIndex = state.toolPartById.get(toolCallId);
    const toolPart = toolIndex !== undefined ? state.currentMessage.content.parts[toolIndex] : undefined;
    const args = toolPart?.type === 'tool-invocation' ? toolPart.toolInvocation.args : undefined;
    this.#session.emit({
      type: 'subagent_start',
      toolCallId,
      agentType: toolName.slice('agent-'.length),
      task: getString(getRecord(args)?.prompt) ?? '',
      modelId: '',
    });
  }

  /** Close an `agent-<key>` delegation once its tool call settles. */
  private endDelegatedSubagent(
    toolCallId: string,
    subagent: ActiveSubagentState,
    result: unknown,
    isError: boolean,
  ): void {
    this.#session.emit({
      type: 'subagent_end',
      toolCallId,
      agentType: subagent.agentType,
      result:
        getString(getRecord(result)?.text) ?? (typeof result === 'string' ? result : (JSON.stringify(result) ?? '')),
      isError,
      durationMs: subagent.startedAt !== undefined ? Date.now() - subagent.startedAt : 0,
    });
  }

  /** Set when the observer or reflector stopped the run, so its end says why. */
  #memoryFailureAbort = false;

  #takeAbortReason(reason?: string): string | undefined {
    return this.#memoryFailureAbort ? MEMORY_FAILURE_ABORT_REASON : reason;
  }

  private abortForOmFailure({ operationType, stage, error }: { operationType: string; stage: string; error: string }) {
    this.#session.emit({
      type: 'error',
      error: new Error(`Observational memory ${operationType} ${stage} failed: ${error}`),
    });
    this.#memoryFailureAbort = true;
    this.#session.abortRun();
  }

  /**
   * Process a stream response. Production runs stream through
   * `processSubscribedThreadStream`; only tests call this entry directly.
   */
  async processStream(
    response: { fullStream: AsyncIterable<StreamChunk> },
    requestContextInput?: RequestContext,
  ): Promise<{ message: MastraDBMessage; suspended?: boolean } | undefined> {
    const state = this.createStreamState();
    const requestContext = await this.#machinery.buildRequestContext(requestContextInput);
    this.#session.run.nextOperation();
    this.#session.emit({ type: 'agent_start' });

    let result: { message: MastraDBMessage; suspended?: boolean } | undefined;
    let error = false;
    let aborted = false;
    let bailed = false;

    const consume = async (): Promise<void> => {
      for await (const chunk of response.fullStream) {
        if (bailed) return;
        result = await this.processStreamChunk(state, chunk, requestContext);
        if (chunk.type === 'error') {
          error = true;
        }
        if (chunk.type === 'abort') {
          aborted = true;
        }
        if (
          result ||
          chunk.type === 'finish' ||
          chunk.type === 'error' ||
          chunk.type === 'abort' ||
          chunk.type === 'tripwire' ||
          chunk.type === 'tool-call-suspended' ||
          this.#session.run.isAbortRequested()
        ) {
          result ??= this.finishStreamState(state);
          break;
        }
      }
    };

    const bailGuard = new AbortController();
    try {
      const outcome = await Promise.race([
        consume(),
        abortDeadline(this.#session.run, bailGuard.signal, ABORT_STREAM_GRACE_MS),
      ]);
      bailed = outcome === abortBailed;
    } finally {
      bailGuard.abort();
    }

    result ??= this.finishStreamState(state);

    // A non-success terminal finish reason (e.g. a `claude-fable-5`
    // content-filter refusal) becomes an explicit error so the run never
    // silently stops without a visible terminal state.
    if (state.terminalError && !error && !aborted && !this.#session.run.isAbortRequested() && !result.suspended) {
      error = true;
      this.#session.emit({
        type: 'error',
        error: new Error(state.terminalError),
        finishReason: state.terminalFinishReason,
      });
    }

    const reason = error
      ? 'error'
      : result.suspended
        ? 'suspended'
        : aborted || this.#session.run.isAbortRequested()
          ? 'aborted'
          : 'complete';
    await this.#session.finishAgentRun(
      reason,
      reason === 'aborted' ? { abortReason: this.#takeAbortReason() } : undefined,
    );
    this.#memoryFailureAbort = false;

    this.#session.run.reset();

    return result;
  }

  /**
   * Mutates and emits one live accumulated message throughout the assistant turn.
   * Consumers that require a point-in-time value must copy or serialize at their
   * ownership boundary. Do not restore producer-side per-delta snapshots: even
   * selective snapshots retain growing historical text and allocate message/part
   * shells for every token.
   */
  async processStreamChunk(
    state: StreamState,
    chunk: StreamChunk,
    requestContext: RequestContext,
    agent: Agent = this.#machinery.getAgent(),
  ): Promise<{ message: MastraDBMessage; suspended?: boolean } | undefined> {
    if ('runId' in chunk && chunk.runId) {
      this.#session.run.setRunId({ runId: chunk.runId });
      this.#session.__captureRunThreadOwnerId(chunk.runId, requestContext);
    }

    if (isSpanChunk(chunk)) {
      const partIndex = state.currentMessage.content.parts.length;
      if (chunk.type === 'text-start') {
        state.spans.fold(state.currentMessage.content.parts, chunk);
        const part = state.spans.openTextSpan(state.currentMessage.content.parts, chunk.payload.id);
        state.announcedTextSpans.add(chunk.payload.id);
        this.emitInitialPart(state, partIndex, structuredClone(part));
        return undefined;
      }
      if (chunk.type === 'reasoning-start') {
        state.spans.fold(state.currentMessage.content.parts, chunk);
        const part = state.spans.openReasoningSpan(state.currentMessage.content.parts, chunk.payload.id);
        state.announcedReasoningSpans.add(chunk.payload.id);
        this.emitInitialPart(state, partIndex, structuredClone(part));
        return undefined;
      }

      const folded = state.spans.fold(state.currentMessage.content.parts, chunk);
      if (!folded) return undefined;

      const index = state.currentMessage.content.parts.indexOf(folded.part);
      if (index === -1) return undefined;

      if (chunk.type === 'text-delta' && folded.part.type === 'text') {
        if (!state.announcedTextSpans.delete(chunk.payload.id) && folded.created) {
          this.emitInitialPart(state, index, { ...folded.part, text: '' });
        }
        this.#session.emit({
          type: 'message_update',
          id: state.currentMessage.id,
          event: { type: 'text-delta', delta: chunk.payload.text },
        });
      } else if (chunk.type === 'reasoning-delta' && folded.part.type === 'reasoning') {
        if (!state.announcedReasoningSpans.delete(chunk.payload.id) && folded.created) {
          this.emitMessagePart(state, index);
        } else {
          this.#session.emit({
            type: 'message_update',
            id: state.currentMessage.id,
            event: { type: 'reasoning-delta', index, delta: chunk.payload.text },
          });
        }
      } else {
        this.emitMessagePart(state, index);
      }
      return undefined;
    }

    switch (chunk.type) {
      case 'step-start': {
        // Adopt the loop's response message id so the streamed turn and its
        // persisted copy share one identity (clients dedupe by id). The loop
        // mints a new id only when it seals one persisted response and opens
        // the next, so every id after the first marks that boundary — rotate
        // with it, or the persisted tail comes back as a duplicate on reload.
        // An emitted id never changes, and an id binds to one message only.
        const payload = getPayload(chunk);
        const messageId = getString(payload.messageId);
        if (!messageId) break;
        if (state.offeredResponseIds.has(messageId)) {
          if (messageId === state.currentMessage.id) {
            this.stampResponseModel(state.currentMessage, payload);
            this.emitPendingModelFallbacks(state);
          }
          break;
        }
        // A resumed tool can finish before the first model step starts. Seal
        // that tool-only prelude without changing its already observable id.
        if (
          state.offeredResponseIds.size > 0 ||
          (state.completedToolPrelude &&
            state.currentMessage.content.parts.every(
              part => part.type === 'tool-invocation' && part.toolInvocation.state === 'result',
            ))
        ) {
          this.finishCurrentMessageAndRotate(state);
        }
        state.completedToolPrelude = false;
        state.offeredResponseIds.add(messageId);
        if (!this.isCurrentMessageObserved(state)) {
          state.currentMessage.id = messageId;
        }
        this.stampResponseModel(state.currentMessage, payload);
        if (state.currentMessage.id === messageId) this.emitPendingModelFallbacks(state);
        break;
      }

      case 'tool-call-input-streaming-start': {
        const payload = getPayload(chunk);
        const toolCallId = getString(payload.toolCallId) ?? '';
        const toolName = getString(payload.toolName) ?? '';
        const title = getString(payload.title);
        this.#session.emit({
          type: 'tool_input_start',
          threadId: state.threadId,
          toolCallId,
          toolName,
          title,
          messageId: state.currentMessage.id,
        });
        break;
      }

      case 'tool-call-delta': {
        const payload = getPayload(chunk);
        const toolCallId = getString(payload.toolCallId) ?? '';
        const argsTextDelta = getString(payload.argsTextDelta) ?? '';
        const toolName = getString(payload.toolName);
        const transform = getTransformedToolPayload(chunk.metadata, 'display', 'input-delta');
        if (!transform?.suppress) {
          this.#session.emit({
            type: 'tool_input_delta',
            threadId: state.threadId,
            toolCallId,
            argsTextDelta: hasTransformedToolPayload(transform) ? transform.transformed : argsTextDelta,
            toolName,
            messageId: state.currentMessage.id,
          });
        }
        break;
      }

      case 'tool-call-input-streaming-end': {
        const toolCallId = getString(getPayload(chunk).toolCallId) ?? '';
        this.#session.emit({
          type: 'tool_input_end',
          threadId: state.threadId,
          toolCallId,
          messageId: state.currentMessage.id,
        });
        break;
      }

      case 'tool-call': {
        const toolCall = getPayload(chunk);
        const toolCallId = getString(toolCall.toolCallId) ?? '';
        const toolName = getString(toolCall.toolName) ?? '';
        const args = getDisplayTransform(chunk.metadata, 'input-available', toolCall.args);
        const title = getString(toolCall.title);
        const toolIndex = state.currentMessage.content.parts.length;
        state.currentMessage.content.parts.push({
          type: 'tool-invocation',
          toolInvocation: {
            state: 'call',
            toolCallId,
            toolName,
            args,
          },
          title,
        });
        state.toolPartById.set(toolCallId, toolIndex);
        this.emitMessagePart(state, toolIndex);
        this.#session.emit({
          type: 'tool_start',
          threadId: state.threadId,
          toolCallId,
          toolName,
          args,
          title,
        });
        break;
      }

      case 'tool-result': {
        const toolResult = getPayload(chunk);
        this.applyToolOutcome(state, {
          toolCallId: getString(toolResult.toolCallId) ?? '',
          toolName: getString(toolResult.toolName) ?? '',
          result: getDisplayTransform(chunk.metadata, 'output-available', toolResult.result),
          isError: isToolResultError(toolResult),
          providerMetadata: isProviderMetadata(toolResult.providerMetadata) ? toolResult.providerMetadata : undefined,
        });
        break;
      }

      case 'tool-error': {
        const toolError = getPayload(chunk);
        // Error instances JSON-serialize to `{}`; keep the message so failure text survives SSE + persistence.
        this.applyToolOutcome(state, {
          toolCallId: getString(toolError.toolCallId) ?? '',
          toolName: getString(toolError.toolName) ?? '',
          result: getDisplayTransform(chunk.metadata, 'error', getErrorFromUnknown(toolError.error).message),
          isError: true,
          providerMetadata: isProviderMetadata(toolError.providerMetadata) ? toolError.providerMetadata : undefined,
        });
        break;
      }

      case 'tool-output': {
        // Chunks streamed by a subagent delegated through `Agent.agents` (the `agent-<key>` tools).
        // Mirror the built-in subagent tool so the delegation shows up in `activeSubagents`.
        const toolOutput = getPayload(chunk);
        const toolCallId = getString(toolOutput.toolCallId) ?? '';
        const toolName = getString(toolOutput.toolName) ?? '';
        const output = getRecord(toolOutput.output);
        if (output?.from !== 'AGENT' || !toolName.startsWith('agent-')) break;

        const agentType = toolName.slice('agent-'.length);
        if (!this.#session.displayState.get().activeSubagents.has(toolCallId)) {
          this.startDelegatedSubagent(state, toolCallId, toolName);
        }

        const nested = getRecord(output.payload) ?? {};
        switch (output.type) {
          case 'text-delta':
            this.#session.emit({
              type: 'subagent_text_delta',
              toolCallId,
              agentType,
              textDelta: getString(nested.text) ?? '',
            });
            break;
          case 'tool-call':
            this.#session.emit({
              type: 'subagent_tool_start',
              toolCallId,
              agentType,
              subToolName: getString(nested.toolName) ?? '',
              subToolArgs: nested.args,
            });
            break;
          case 'tool-result':
          case 'tool-error':
            this.#session.emit({
              type: 'subagent_tool_end',
              toolCallId,
              agentType,
              subToolName: getString(nested.toolName) ?? '',
              subToolResult: output.type === 'tool-error' ? nested.error : nested.result,
              isError: output.type === 'tool-error' || isToolResultError(nested),
            });
            break;
        }
        break;
      }

      case 'tool-output-denied': {
        const payload = getPayload(chunk);
        const toolCallId = getString(payload.toolCallId) ?? '';
        const toolName = getString(payload.toolName) ?? '';
        const approval = getRecord(payload.approval);
        const reason = getString(approval?.reason);
        const approvalTransform = getTransformedToolPayload(chunk.metadata, 'display', 'approval');
        const args = hasTransformedToolPayload(approvalTransform)
          ? approvalTransform.transformed
          : getDisplayTransform(chunk.metadata, 'input-available', payload.args);
        const toolIndex = state.toolPartById.get(toolCallId);
        const existing = toolIndex !== undefined ? state.currentMessage.content.parts[toolIndex] : undefined;
        const toolInvocation = {
          state: 'output-denied' as const,
          toolCallId,
          toolName,
          args,
          approval: {
            id: getString(approval?.id) ?? '',
            approved: false as const,
            ...(reason ? { reason } : {}),
          },
        };

        const partIndex = toolIndex ?? state.currentMessage.content.parts.length;
        if (existing && existing.type === 'tool-invocation') {
          existing.toolInvocation = Object.assign(existing.toolInvocation, toolInvocation);
        } else {
          state.currentMessage.content.parts.push({ type: 'tool-invocation', toolInvocation });
          state.toolPartById.set(toolCallId, partIndex);
        }

        this.emitMessagePart(state, partIndex);
        this.#session.emit({
          type: 'tool_end',
          threadId: state.threadId,
          toolCallId,
          result: reason,
          isError: false,
          denied: true,
        });
        break;
      }

      case 'tool-call-approval': {
        const toolCallId = getString(getPayload(chunk).toolCallId) ?? '';
        const toolName = getString(getPayload(chunk).toolName) ?? '';
        const approvalTransform = getTransformedToolPayload(chunk.metadata, 'display', 'approval');
        const toolArgs = hasTransformedToolPayload(approvalTransform)
          ? approvalTransform.transformed
          : getDisplayTransform(chunk.metadata, 'input-available', getPayload(chunk).args);

        // Resolve the call against the run that raised it, not the session's
        // currently-bound thread/run/resource. The session can switch thread or
        // be re-scoped to another resource while this run is still streaming,
        // and the agent looks up the suspended run by `threadId`/`resourceId`
        // — resolving with the newly-bound identity would fail to find this
        // run, or resume it against the wrong thread. `chunk.runId` names the run
        // that emitted the approval, so a newer run on the session cannot
        // redirect the resume.
        const binding = {
          threadId: state.threadId,
          runId: chunk.runId ?? this.#session.run.getRunId() ?? undefined,
          resourceId: this.#session.identity.getResourceId(),
          // Pinned for the same reason: a mode switch swaps `getAgent()` and a
          // successor run replaces the session's abort controller, so both must
          // be read now — while this run is the session's current run.
          agent,
          abortSignal: this.#session.run.getAbortSignal(),
        };
        // Captured with the binding, before any storage read: a rebind during a
        // read must stop a replayed call from being offered on the new binding.
        const boundGeneration = this.#session.run.bindingGeneration();
        const stillBound = () => this.#isStillBound(state, boundGeneration);

        if (
          binding.runId &&
          this.#machinery.getRunScope(binding.runId)?.get(SOURCE_APPROVAL_CALLS_KEY)?.has(toolCallId)
        )
          break;

        // A retained approval prompt can be replayed after this run has already
        // advanced to a generic tool suspension. Ignore that obsolete prompt and
        // let the matching `tool-call-suspended` chunk restore the current gate.
        const currentRunId = binding.runId;
        const currentThreadId = binding.threadId;
        const pubsub = typeof agent.getPubSub === 'function' ? agent.getPubSub() : undefined;
        // A replayed call from a run another process holds (this session was
        // reopened there, as during a deploy) is judged by saved rules alone, as
        // a stored approval is: this session's auto-approve and grants are the
        // host's defaults, not what the user chose when the call was parked.
        // Otherwise it would approve the call itself with a replay context that
        // carries no user, fail, and leave nothing here for the user to answer.
        const heldElsewhere =
          !!pubsub &&
          reachesOtherProcesses(pubsub) &&
          !!currentRunId &&
          !agentThreadStreamRuntime.hasThreadRun(currentRunId, pubsub);
        const getLeaseProvider = (pubsub as { getLeaseProvider?: () => unknown } | undefined)?.getLeaseProvider;
        const hasPersistentLease = getLeaseProvider
          ? getLeaseProvider.call(pubsub) !== undefined
          : isLeaseProvider(pubsub);
        const currentSuspension =
          currentRunId && currentThreadId && hasPersistentLease
            ? agentThreadStreamRuntime.getResumableThreadRunSuspension(
                {
                  threadId: currentThreadId,
                  resourceId: binding.resourceId,
                  runId: currentRunId,
                  toolCallId,
                },
                pubsub,
              )
            : undefined;
        let currentSuspensionRequiresApproval = currentSuspension ? currentSuspension.kind === 'approval' : undefined;
        if (
          currentRunId &&
          hasPersistentLease &&
          currentSuspensionRequiresApproval === undefined &&
          typeof agent.listSuspendedRuns === 'function'
        ) {
          try {
            const result = await agent.listSuspendedRuns({
              threadId: currentThreadId,
              resourceId: binding.resourceId,
            });
            currentSuspensionRequiresApproval = result?.runs
              .find(run => run.runId === currentRunId)
              ?.toolCalls.find(toolCall => toolCall.toolCallId === toolCallId)?.requiresApproval;
          } catch (error) {
            // For a run another process holds, a failed read leaves this open:
            // the wait below keeps reading and offers the call only once storage
            // confirms it still awaits approval.
            if (
              !heldElsewhere &&
              (!(error instanceof MastraError) || error.id !== 'AGENT_LIST_SUSPENDED_RUNS_NO_STORAGE')
            ) {
              throw error;
            }
          }
        }
        if (currentSuspensionRequiresApproval === false) {
          break;
        }
        if (heldElsewhere && !stillBound()) break;

        if (
          this.#session.approval.isArmed({ toolCallId, threadId: binding.threadId, runId: binding.runId }) ||
          (binding.runId && this.#machinery.getRunScope(binding.runId)?.get(SOURCE_APPROVAL_CALLS_KEY)?.has(toolCallId))
        )
          break;

        // The holder saves the run as suspended shortly after it parks, and only
        // then can it be resumed from here. Wait for that before offering the
        // call, so an answer cannot arrive before it can land.
        if (
          heldElsewhere &&
          !(await this.#waitForStoredCall([agent], binding, toolCallId, { approval: true, stillBound }))
        )
          break;
        const policy = this.#session.resolveToolApproval(toolName, requestContext, { savedRulesOnly: heldElsewhere });

        if (policy === 'allow') {
          await this.#session.approveToolCall({ toolCallId, requestContext, ...binding });
          break;
        }

        if (policy === 'deny') {
          await this.#session.declineToolCall({ toolCallId, requestContext, ...binding });
          break;
        }

        // Record the owning agent under the same run-scope key the suspension
        // path uses, so approval-gated calls (which never emit a
        // `tool-call-suspended` chunk) are covered by the invariant that a run
        // is only resumed by the agent that parked it.
        if (binding.runId) {
          const approvalRunScope = this.#machinery.getRunScope(binding.runId);
          if (!approvalRunScope?.get(SUSPENDED_RUN_AGENT_KEY)) {
            approvalRunScope?.set(SUSPENDED_RUN_AGENT_KEY, agent);
          }
        }

        const armApproval = () => {
          const promise = this.#session.approval.arm({
            toolName,
            toolCallId,
            threadId: binding.threadId,
            runId: binding.runId,
            heldElsewhere,
          });
          this.#session.emit({
            type: 'tool_approval_required',
            threadId: state.threadId,
            toolCallId,
            toolName,
            args: toolArgs,
          });
          return promise;
        };
        const armedBindingGeneration = this.#session.run.bindingGeneration();
        let approvalPromise = armApproval();
        const stopWatchingElsewhere = heldElsewhere
          ? this.#releaseWhenAnsweredElsewhere(agent, binding, toolCallId)
          : undefined;

        try {
          while (true) {
            const approval = await approvalPromise;

            // Detaching the host releases the gate without a decision: the run
            // stays parked in storage, so there is nothing to resume or settle.
            if (approval.decision === 'detached') break;

            // A gated `session.abort()` releases a parked gate as a decline and
            // defers the stream/signal teardown to us, so the decline can still be
            // driven through the (live) agent run and persist an `output-denied`
            // result. Claim that captured origin to detect it: the session's abort
            // flag is not a usable proxy for "this run was aborted while parked",
            // because it is shared across run generations and threads — a successor
            // run's abort (or one scoped to another thread) would otherwise cancel
            // this parked gate's continuation.
            const deferredAbortOrigin = this.#session.takeDeferredAbortOrigin();
            const deferredAbort = deferredAbortOrigin !== undefined;

            let dispatchAttempted = false;
            const onDispatch = () => {
              dispatchAttempted = true;
            };
            try {
              if (!deferredAbort && approval.decision === 'approve') {
                await this.#session.approveToolCall(
                  {
                    toolCallId,
                    requestContext: approval.requestContext ?? requestContext,
                    ...binding,
                  },
                  onDispatch,
                );
              } else {
                await this.#session.declineToolCall(
                  {
                    toolCallId,
                    requestContext: approval.requestContext ?? requestContext,
                    ...binding,
                    declineContext: deferredAbort
                      ? { reason: ABORTED_BY_USER_REASON, message: ABORTED_BY_USER_REASON }
                      : approval.declineContext,
                  },
                  onDispatch,
                );
              }
            } catch (error) {
              // The stop that claimed this gate has done all it will. Release whoever waits on it instead of leaving
              // them to time out; its teardown is not fired here.
              deferredAbortOrigin?.settle?.();
              // The gate was released when the answer was accepted. If the resume
              // failed while the run is still parked on this call, re-arm the gate
              // so the answer can be retried instead of being lost.
              if (
                deferredAbort ||
                binding.abortSignal?.aborted ||
                !this.#isStillBound(state, armedBindingGeneration) ||
                (dispatchAttempted &&
                  !(await this.#confirmAwaitingApproval(agent, binding, toolCallId, () =>
                    this.#isStillBound(state, armedBindingGeneration),
                  )))
              ) {
                throw error;
              }
              this.#session.emit({ type: 'error', error: getErrorFromUnknown(error) });
              approvalPromise = armApproval();
              continue;
            }

            if (deferredAbort) {
              // The denial chunk the agent emits for this decline can never reach
              // us: we are blocking the consumer loop that would read it, and the
              // teardown below ends the loop. Settle the call locally so the
              // display state shows the denied result instead of a call stuck
              // mid-flight.
              this.settleToolCallAsDenied(state, { toolCallId, toolName, args: toolArgs });
              this.#session.completeDeferredAbort(deferredAbortOrigin);
            }
            break;
          }
        } finally {
          stopWatchingElsewhere?.();
        }
        break;
      }

      case 'tool-call-suspended': {
        const suspToolCallId = getString(getPayload(chunk).toolCallId) ?? '';
        const suspToolName = getString(getPayload(chunk).toolName) ?? '';
        const suspArgs = getDisplayTransform(chunk.metadata, 'input-available', getPayload(chunk).args);
        const suspPayload = getDisplayTransform(chunk.metadata, 'suspend', getPayload(chunk).suspendPayload);
        const suspResumeSchema = getString(getPayload(chunk).resumeSchema);

        // Capture the whole binding before the memory-resolution await below:
        // a rebind during that await must not pair this run with the new
        // session's resource.
        const suspRunId = this.#session.run.getRunId();
        const suspThreadId = state.threadId;
        const suspResourceId = state.resourceId;
        const suspBoundGeneration = this.#session.run.bindingGeneration();
        // Storage lookups below can outlast a thread switch: a result for the
        // old binding must not register a suspension or end the new thread's run.
        const suspStillBound = () => this.#isStillBound(state, suspBoundGeneration);
        let emitSuspension = true;
        if (suspRunId) {
          // As for a replayed approval: when another process holds this run,
          // offer the suspension only once that process has saved the run as
          // suspended, so an answer cannot arrive before a resume can reach it.
          const suspPubsub = typeof agent.getPubSub === 'function' ? agent.getPubSub() : undefined;
          if (
            suspPubsub &&
            reachesOtherProcesses(suspPubsub) &&
            !agentThreadStreamRuntime.hasThreadRun(suspRunId, suspPubsub) &&
            // A subscription restored for another mode can replay this suspension, so
            // look for the run under every agent, as resuming it does.
            !(await this.#waitForStoredCall(
              new Set([agent, ...(this.#machinery.getAgents?.() ?? [])]),
              {
                runId: suspRunId,
                threadId: suspThreadId,
                resourceId: suspResourceId,
                abortSignal: this.#session.run.getAbortSignal(),
              },
              suspToolCallId,
              { approval: false, stillBound: suspStillBound },
            ))
          ) {
            break;
          }
          const runScope = this.#machinery.getRunScope(suspRunId);
          // A subscription restored for the current mode can replay this
          // suspension after a plan→build transition. Keep the agent that first
          // owned the run so a later resume reaches its original snapshot.
          if (!runScope?.get(SUSPENDED_RUN_AGENT_KEY)) {
            runScope?.set(SUSPENDED_RUN_AGENT_KEY, agent);
          }
          // Resolve the run's memory with its own RequestContext while the
          // stream is still live: abort settlement runs after the context is
          // gone, and a dynamic memory config would resolve differently (or
          // not at all) against an empty context. A resolution failure is not
          // fatal — settlement falls back to a bare getMemory().
          if (runScope && !runScope.get(SUSPENDED_RUN_MEMORY_KEY)) {
            try {
              const suspMemory = await agent.getMemory({ requestContext });
              if (suspMemory) runScope.set(SUSPENDED_RUN_MEMORY_KEY, suspMemory);
            } catch {
              // Leave the key unset; settlement uses its fallback path.
            }
          }
          if (!suspStillBound()) break;
          if (suspThreadId) {
            // Record the thread/resource the stream is bound to right now: if
            // the session is later rebound while this run stays suspended,
            // abort settlement must still target where the suspended
            // invocation was persisted. register() preserves the original
            // binding when a replayed stream re-emits the same suspension.
            emitSuspension = !this.#session.suspensions.has({
              toolCallId: suspToolCallId,
              runId: suspRunId,
              threadId: suspThreadId,
              resourceId: suspResourceId,
            });
            this.#session.__registerStreamSuspension(
              {
                toolCallId: suspToolCallId,
                runId: suspRunId,
                toolName: suspToolName,
                threadId: suspThreadId,
                resourceId: suspResourceId,
              },
              // The thread subscription can replay a suspension from another mode's agent.
              runScope?.get(SUSPENDED_RUN_AGENT_KEY),
            );
          }
        }
        state.isSuspended = true;

        const suspensionEvent: AgentControllerEvent = {
          type: 'tool_suspended',
          resourceId: suspResourceId,
          threadId: suspThreadId,
          runId: suspRunId ?? undefined,
          toolCallId: suspToolCallId,
          toolName: suspToolName,
          args: suspArgs,
          suspendPayload: suspPayload,
          resumeSchema: suspResumeSchema,
        };
        if (emitSuspension) this.#session.emit(suspensionEvent);
        else this.#session.displayState.apply(suspensionEvent);

        break;
      }

      case 'error': {
        const errorPayload = getPayload(chunk);
        const streamError = getErrorFromUnknown(errorPayload.error);
        // A chunk that names the tool call it failed for reports a failure of that call
        // only: the run stays alive, so suspensions parked for sibling calls of the same
        // run stay resumable.
        const failedToolCallId = getString(errorPayload.toolCallId);
        this.#session.emit({ type: 'error', error: streamError });
        if (!(streamError instanceof AgentThreadLeaseLostError)) {
          this.retractFailedRunSuspensions({
            resourceId: state.resourceId,
            threadId: state.threadId,
            runId: chunk.runId ?? this.#session.run.getRunId(),
            reason: streamError.message,
            toolCallId: failedToolCallId,
          });
        }
        break;
      }

      case 'tripwire': {
        // A processor tripwire ends the run with no `finish` chunk. Record it as
        // the terminal error so the run settles with a visible reason.
        const payload = getPayload(chunk);
        const reason = getString(payload.reason) || 'A processor stopped the run.';
        const processorId = getString(payload.processorId);
        const errorMessage = processorId ? `Processor "${processorId}" stopped the run: ${reason}` : reason;
        this.setStopReason(state.currentMessage, 'error', true);
        this.setErrorMessage(state.currentMessage, errorMessage);
        state.terminalError = errorMessage;
        state.terminalFinishReason = 'tripwire';
        this.retractFailedRunSuspensions({
          resourceId: state.resourceId,
          threadId: state.threadId,
          runId: chunk.runId ?? this.#session.run.getRunId(),
          reason: errorMessage,
        });
        break;
      }

      case 'step-finish': {
        state.completedToolPrelude =
          state.offeredResponseIds.size === 0 &&
          this.hasCurrentMessageContent(state) &&
          state.currentMessage.content.parts.every(
            part => part.type === 'tool-invocation' && part.toolInvocation.state === 'result',
          );
        const stepUsage = toStepTokenUsage(getRecord(getPayload(chunk).output)?.usage);
        if (stepUsage) {
          const bindingGeneration = this.#session.run.bindingGeneration();
          let savedUsage: TokenUsage | undefined;
          try {
            // The execution callback finishes before this chunk is broadcast.
            // Replace the hydrated total, rather than adding already-saved replay.
            if (state.threadId) {
              const thread = await this.#session.thread.getById({ threadId: state.threadId });
              savedUsage = thread?.metadata?.tokenUsage as TokenUsage | undefined;
            }
          } catch {
            // Keep the last projection if storage cannot be read; replay is not a new measurement.
            break;
          }
          if (
            this.#session.run.bindingGeneration() !== bindingGeneration ||
            this.#session.thread.getId() !== state.threadId ||
            this.#session.identity.getResourceId() !== state.resourceId
          )
            break;
          if (savedUsage) this.#session.setTokenUsage({ ...createEmptyTokenUsage(), ...savedUsage });
          else this.#session.addUsage(stepUsage);
          this.#session.emit({ type: 'usage_update', usage: stepUsage, total: this.#session.getTokenUsage() });
        }
        break;
      }

      case 'finish': {
        const finishReason = getString(getRecord(getPayload(chunk).stepResult)?.reason) ?? '';
        const finishProviderMetadata =
          getRecord(getPayload(chunk).metadata)?.providerMetadata ?? getPayload(chunk).providerMetadata;
        // A server-side fallback means the turn was answered by a different
        // model than the one the user selected (e.g. fable-5 declined and the
        // fallback served the response). Surface that, otherwise the
        // substitution is invisible.
        const fallbackNotice = describeServerSideFallback(finishProviderMetadata);
        if (fallbackNotice) {
          this.#session.emit({ type: 'info', message: fallbackNotice });
        }
        if (finishReason === 'stop' || finishReason === 'end-turn') {
          this.setStopReason(state.currentMessage, 'complete', true);
        } else if (finishReason === 'tool-calls') {
          this.setStopReason(state.currentMessage, 'tool_use', true);
        } else {
          // Non-success terminal reasons (e.g. `content-filter` from a
          // `claude-fable-5` refusal, `error`, or `length`) must become an
          // explicit terminal error rather than a silent `complete`. Otherwise
          // the run ends with no final message and no error, leaving the user
          // unable to tell whether it completed, failed, or is still active.
          const errorMessage = describeNonSuccessFinishReason(finishReason, finishProviderMetadata);
          if (errorMessage) {
            this.setStopReason(state.currentMessage, 'error', true);
            this.setErrorMessage(state.currentMessage, errorMessage);
            state.terminalError = errorMessage;
            state.terminalFinishReason = finishReason;
          } else {
            this.setStopReason(state.currentMessage, 'complete', true);
          }
        }
        break;
      }

      case 'goal': {
        // In-loop goal evaluation marks a boundary between assistant attempts.
        // Close the current assistant message before rendering the judge result
        // so a continuation starts a fresh message instead of overwriting the
        // previous attempt in streaming UIs.
        this.finishCurrentMessageAndRotate(state);
        // Forward the payload so consumers (the TUI's judge display) can render
        // judge progress and the decision.
        const goalPayload = getPayload(chunk);
        if (isGoalEvaluationPayload(goalPayload)) {
          this.#session.emit({ type: 'goal_evaluation', payload: goalPayload });
        }
        break;
      }

      case 'is-task-complete': {
        // The completion check marks a boundary between attempts, like `goal`:
        // close the current message and forward the verdict to subscribers.
        this.finishCurrentMessageAndRotate(state);
        const taskCompletePayload = getPayload(chunk);
        if (isTaskCompletePayload(taskCompletePayload)) {
          this.#session.emit({ type: 'task_complete_evaluation', payload: taskCompletePayload });
        }
        break;
      }

      // Observational Memory data parts
      // NOTE: OM data parts arrive in { type, data: { ... } } form — NOT { type, payload }
      case 'data-om-status':
      case 'data-om-observation-start':
      case 'data-om-observation-end':
      case 'data-om-observation-failed':
      case 'data-om-buffering-start':
      case 'data-om-buffering-end':
      case 'data-om-buffering-failed':
      case 'data-om-activation':
      case 'data-om-thread-update': {
        const event = omEventFromChunk(chunk, this.#session.thread.getId() ?? undefined);
        if (event) this.#session.emit(event);
        // Only a final observation/reflection failure can stop the run; buffering is background work.
        const payload = chunk.type === 'data-om-observation-failed' ? getDataRecord(chunk) : undefined;
        if (payload) {
          const operationType = getOperationType(payload.operationType);
          // A retrying marker reports one failed attempt of a cycle OM is still working on;
          // only the cycle's final failure may stop the run.
          const retrying = Object.hasOwn(payload, 'retrying') && payload.retrying === true;
          if (
            !retrying &&
            (!Object.hasOwn(payload, 'failurePolicy') ||
              !Object.hasOwn(payload, 'failureKind') ||
              payload.failurePolicy !== 'continue' ||
              payload.failureKind !== (operationType === 'reflection' ? 'reflector-model' : 'observer-model'))
          ) {
            this.abortForOmFailure({ operationType, stage: 'run', error: getString(payload.error) ?? 'Unknown error' });
            return { message: state.currentMessage };
          }
        }
        break;
      }
      case 'data-signal': {
        const payload = getDataRecord(chunk);
        if (payload) {
          const message = this.createSignalMessage('data-signal', payload);
          this.#session.emit({ type: 'message_start', message });
          this.#session.emit({ type: 'message_end', id: message.id });
        }
        break;
      }
      case 'data-user-message': {
        const payload = getDataRecord(chunk);
        if (payload) {
          this.finishCurrentMessageAndRotate(state);
          const message = this.createSignalMessage('data-user-message', payload);
          this.#session.emit({ type: 'message_start', message });
          this.#session.emit({ type: 'message_end', id: message.id });
        }
        break;
      }
      // Back-compat: persisted streams may still contain data-system-reminder parts
      case 'data-system-reminder': {
        const payload = getDataRecord(chunk);
        if (payload) {
          const message = this.createSignalMessage('data-system-reminder', payload);
          this.#session.emit({ type: 'message_start', message });
          this.#session.emit({ type: 'message_end', id: message.id });
        }
        break;
      }
      case 'data-mastracode-tool-progress': {
        const d = (chunk as any).data as Record<string, any> | undefined;
        if (d?.toolCallId && d?.progress !== undefined) {
          this.#session.emit({
            type: 'tool_update',
            threadId: state.threadId,
            toolCallId: d.toolCallId,
            partialResult: d.progress,
          });
          const output = formatToolProgressOutput(d.progress);
          if (output) {
            this.#session.emit({
              type: 'shell_output',
              threadId: state.threadId,
              toolCallId: d.toolCallId,
              output,
              stream: 'stdout',
            });
          }
        }
        break;
      }

      case 'data-mastracode-model-fallback':
        state.pendingModelFallbackParts.push({ type: chunk.type, data: chunk.data });
        break;

      // Sandbox streaming data chunks (from workspace execute_command tool)
      case 'data-sandbox-stdout': {
        const d = getDataRecord(chunk);
        const output = getString(d?.output);
        const toolCallId = getString(d?.toolCallId);
        if (output && toolCallId) {
          this.#session.emit({ type: 'shell_output', threadId: state.threadId, toolCallId, output, stream: 'stdout' });
        }
        break;
      }
      case 'data-sandbox-stderr': {
        const d = getDataRecord(chunk);
        const output = getString(d?.output);
        const toolCallId = getString(d?.toolCallId);
        if (output && toolCallId) {
          this.#session.emit({ type: 'shell_output', threadId: state.threadId, toolCallId, output, stream: 'stderr' });
        }
        break;
      }
      case 'data-sandbox-exit': {
        const d = getDataRecord(chunk);
        const toolCallId = getString(d?.toolCallId);
        const exitCode = getOptionalNumber(d?.exitCode);
        if (toolCallId && exitCode !== undefined) {
          this.#session.emit({
            type: 'command_exit',
            threadId: state.threadId,
            toolCallId,
            exitCode,
            success: getBoolean(d?.success, exitCode === 0),
            killed: getBoolean(d?.killed, false),
            timedOut: getBoolean(d?.timedOut, false),
            error: getString(d?.error),
          });
        }
        break;
      }

      default:
        break;
    }
  }

  /**
   * Settle parked native tool suspensions before aborting their suspended run.
   * The run cannot emit another chunk after `suspend()`, so update the saved
   * assistant message directly instead of leaving its tool invocation in
   * `state: 'call'` forever.
   *
   * Each suspension is settled through its own originating binding: the agent
   * retained on its run scope and the thread/resource it was persisted under.
   * The session may have been rebound (new thread, resource, or agent) while
   * the run stayed suspended, so the current binding cannot be assumed. If one
   * suspension fails to settle, the rest are still attempted and the first
   * error is rethrown for the caller to surface.
   */
  async settleSuspendedToolCallsAsDenied(
    suspensions: Array<{ toolCallId: string; runId: string; toolName: string; threadId: string; resourceId: string }>,
  ): Promise<void> {
    if (suspensions.length === 0) return;

    const currentMessage = this.#session.displayState.get().currentMessage;
    const currentThreadId = this.#session.thread.getId();
    const currentResourceId = this.#session.identity.getResourceId();
    const currentMessageUpdates = new Map<number, MastraMessagePart>();
    let firstError: Error | undefined;

    for (const suspension of suspensions) {
      try {
        const runScope = this.#machinery.getRunScope(suspension.runId);
        const agent = runScope?.get(SUSPENDED_RUN_AGENT_KEY) ?? this.#machinery.getAgent();
        // Prefer the memory resolved with the run's own RequestContext at
        // suspension time; a bare getMemory() cannot see context-dependent
        // (dynamic or inherited) memory configs.
        const memory = runScope?.get(SUSPENDED_RUN_MEMORY_KEY) ?? (await agent.getMemory());
        const persistedMessages = memory
          ? (await memory.recall({ threadId: suspension.threadId, resourceId: suspension.resourceId })).messages
          : [];
        // The live display message belongs to the session's current binding;
        // only treat it as a candidate when this suspension originated there.
        const candidates =
          currentMessage && suspension.threadId === currentThreadId && suspension.resourceId === currentResourceId
            ? [currentMessage, ...persistedMessages]
            : persistedMessages;
        const changedMessages = new Map<string, MastraDBMessage>();
        let settled = false;

        for (const message of candidates) {
          const partIndex = message.content.parts.findIndex(
            part => part.type === 'tool-invocation' && part.toolInvocation.toolCallId === suspension.toolCallId,
          );
          const part = message.content.parts[partIndex];
          if (!part || part.type !== 'tool-invocation' || part.toolInvocation.state !== 'call') continue;

          part.toolInvocation = Object.assign(part.toolInvocation, {
            state: 'output-denied' as const,
            approval: { id: suspension.toolCallId, approved: false as const, reason: ABORTED_BY_USER_REASON },
          });
          if (message.threadId) changedMessages.set(message.id, message);
          if (message === currentMessage) currentMessageUpdates.set(partIndex, part);
          settled = true;
        }

        if (settled) {
          this.#session.emit({
            type: 'tool_end',
            threadId: suspension.threadId,
            toolCallId: suspension.toolCallId,
            result: ABORTED_BY_USER_REASON,
            isError: false,
            denied: true,
          });
        }
        if (changedMessages.size > 0) {
          await memory?.saveMessages({ messages: [...changedMessages.values()] });
        }
      } catch (error) {
        firstError ??= getErrorFromUnknown(error);
      }
    }

    if (currentMessage) {
      for (const [index, part] of currentMessageUpdates) {
        this.#session.emit({
          type: 'message_update',
          id: currentMessage.id,
          event: { type: 'part', index, part: structuredClone(part) },
        });
      }
    }

    if (firstError) throw firstError;
  }

  /**
   * Mark a tool call as denied on the in-flight assistant message and notify
   * subscribers, mirroring what the `tool-output-denied` chunk would do. Used
   * when the run is torn down before that chunk can be consumed (abort while a
   * tool-approval gate is parked).
   */
  private settleToolCallAsDenied(
    state: StreamState,
    { toolCallId, toolName, args }: { toolCallId: string; toolName: string; args: unknown },
  ): void {
    const toolInvocation: MastraToolInvocationPart['toolInvocation'] = {
      state: 'output-denied',
      toolCallId,
      toolName,
      args,
      approval: { id: toolCallId, approved: false, reason: ABORTED_BY_USER_REASON },
    };

    const toolIndex = state.toolPartById.get(toolCallId);
    const existing = toolIndex !== undefined ? state.currentMessage.content.parts[toolIndex] : undefined;
    const partIndex = toolIndex ?? state.currentMessage.content.parts.length;
    if (existing && existing.type === 'tool-invocation') {
      existing.toolInvocation = Object.assign(existing.toolInvocation, toolInvocation);
    } else {
      state.currentMessage.content.parts.push({ type: 'tool-invocation', toolInvocation });
      state.toolPartById.set(toolCallId, partIndex);
    }

    this.emitMessagePart(state, partIndex);
    this.#session.emit({
      type: 'tool_end',
      threadId: state.threadId,
      toolCallId,
      result: ABORTED_BY_USER_REASON,
      isError: false,
      denied: true,
    });
  }

  /**
   * After a failed resume, whether storage confirms `toolCallId` still awaits
   * approval, so it is safe to offer again: a resume that failed after dispatch
   * may or may not have consumed the snapshot. A read that fails says nothing, so
   * it is retried for a while; a confirmed answer either way ends the wait, and
   * so does an aborted stream or the session being bound elsewhere.
   */
  async #confirmAwaitingApproval(
    agent: Agent,
    binding: { threadId?: string; runId?: string; resourceId?: string; abortSignal?: AbortSignal },
    toolCallId: string,
    stillBound: () => boolean,
  ): Promise<boolean> {
    const deadline = Date.now() + STORED_CALL_WAIT_MS;
    while (!binding.abortSignal?.aborted && stillBound()) {
      const stored = await this.#isStoredCall([agent], binding, toolCallId, { approval: true });
      if (stored !== undefined) return stored && stillBound() && !binding.abortSignal?.aborted;
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, STORED_CALL_POLL_MS));
    }
    return false;
  }

  /**
   * Whether storage lists `toolCallId` as parked on the run that holds it:
   * awaiting approval, or (with `approval: false`) suspended in any way.
   * `undefined` when a read failed, since the agent that failed may hold the
   * call; `false` when every agent that can list runs answered without it.
   */
  async #isStoredCall(
    agents: Iterable<Agent>,
    binding: { threadId?: string; runId?: string; resourceId?: string },
    toolCallId: string,
    { approval }: { approval: boolean },
  ): Promise<boolean | undefined> {
    if (!binding.runId) return false;
    let unknown = false;
    for (const agent of agents) {
      if (typeof agent.listSuspendedRuns !== 'function') continue;
      try {
        const result = await agent.listSuspendedRuns({ threadId: binding.threadId, resourceId: binding.resourceId });
        const call = result?.runs
          .find(run => run.runId === binding.runId)
          ?.toolCalls.find(toolCall => toolCall.toolCallId === toolCallId);
        if (approval ? call?.requiresApproval === true : call) return true;
      } catch {
        // The agent that failed may be the one holding the call.
        unknown = true;
      }
    }
    return unknown ? undefined : false;
  }

  /** Whether the session is still bound to the thread and resource `state` streams for. */
  #isStillBound(state: StreamState, bindingGeneration: number): boolean {
    return (
      this.#session.run.bindingGeneration() === bindingGeneration &&
      this.#session.thread.getId() === state.threadId &&
      this.#session.identity.getResourceId() === state.resourceId
    );
  }

  /**
   * Wait until storage lists `toolCallId` as parked on its run (see
   * `#isStoredCall`). False if the run moves on, this run's stream is
   * abandoned, the session is bound elsewhere, or storage keeps confirming the
   * call is not stored past the deadline: then there is nothing here to
   * answer. While reads fail it keeps trying, more slowly after the deadline,
   * so a storage outage delays the offer instead of losing a call that is
   * still parked.
   */
  async #waitForStoredCall(
    agents: Iterable<Agent>,
    binding: { threadId?: string; runId?: string; resourceId?: string; abortSignal?: AbortSignal },
    toolCallId: string,
    { approval, stillBound }: { approval: boolean; stillBound: () => boolean },
  ): Promise<boolean> {
    const deadline = Date.now() + STORED_CALL_WAIT_MS;
    while (!binding.abortSignal?.aborted && stillBound()) {
      const stored = await this.#isStoredCall(agents, binding, toolCallId, { approval });
      if (!stillBound() || binding.abortSignal?.aborted) return false;
      if (stored === true) return true;
      const pastDeadline = Date.now() >= deadline;
      if (stored === false && pastDeadline) return false;
      await new Promise(resolve =>
        setTimeout(resolve, pastDeadline ? ANSWERED_ELSEWHERE_POLL_MS : STORED_CALL_POLL_MS),
      );
    }
    return false;
  }

  /**
   * While a call from a run another process holds is offered here, watch
   * storage for it to stop awaiting approval: it was answered on the holding
   * process (or the run ended there). Release the local gate without a
   * decision then, so it is not resumed twice and stops showing as waiting,
   * and the consumer loop goes on to read the run's continuation. Returns a
   * stop function.
   */
  #releaseWhenAnsweredElsewhere(
    agent: Agent,
    binding: { threadId?: string; runId?: string; resourceId?: string; abortSignal?: AbortSignal },
    toolCallId: string,
  ): () => void {
    let stopped = false;
    const gate = { toolCallId, threadId: binding.threadId, runId: binding.runId };
    void (async () => {
      while (!stopped && !binding.abortSignal?.aborted) {
        await new Promise(resolve => setTimeout(resolve, ANSWERED_ELSEWHERE_POLL_MS));
        if (stopped || !this.#session.approval.isArmed(gate)) continue;
        // Only a read confirming the call no longer waits releases it: a failed
        // read says nothing about whether anyone answered.
        if ((await this.#isStoredCall([agent], binding, toolCallId, { approval: true })) !== false) continue;
        if (stopped) return;
        this.#session.displayState.clearPendingApprovals(this.#session.approval.detach(gate));
      }
    })();
    return () => {
      stopped = true;
    };
  }

  private finishStreamState(state: StreamState): { message: MastraDBMessage; suspended?: boolean } {
    if (this.hasCurrentMessageContent(state) || !state.lastFinishedMessage) {
      this.finishCurrentMessage(state);
      return { message: state.currentMessage, suspended: state.isSuspended || undefined };
    }

    return { message: state.lastFinishedMessage, suspended: state.isSuspended || undefined };
  }

  private async finishSubscribedStreamRun({
    suspended,
    error,
    aborted,
    resourceId,
    threadId,
    terminalError,
    abortReason,
  }: {
    suspended?: boolean;
    error?: boolean;
    aborted?: boolean;
    resourceId?: string;
    threadId?: string;
    terminalError?: string;
    abortReason?: string;
  }): Promise<void> {
    const reason = error
      ? 'error'
      : suspended
        ? 'suspended'
        : aborted || this.#session.run.isAbortRequested()
          ? 'aborted'
          : 'complete';
    // A follower Session mirrors suspensions from runs it does not own. Once
    // such a run completes (it was resumed elsewhere), its parked calls were
    // answered, so drop them without a cancellation event. An aborted run or a
    // non-success finish (e.g. content-filter) ends the call for good, so
    // retract it with a cancellation event. Error chunks and tripwires retract
    // in their chunk handlers; lease loss keeps them parked.
    const runId = this.#session.run.getRunId();
    if (reason === 'complete' && resourceId && threadId && runId) {
      for (const s of this.#session.suspensions.deleteForRun({ resourceId, threadId, runId })) {
        this.#session.displayState.deletePendingSuspension({
          resourceId: s.resourceId,
          threadId: s.threadId,
          runId: s.runId,
          toolCallId: s.toolCallId,
        });
      }
    } else if (reason === 'aborted') {
      this.retractFailedRunSuspensions({ resourceId, threadId, runId, reason: ABORTED_BY_USER_REASON });
    } else if (reason === 'error' && terminalError) {
      this.retractFailedRunSuspensions({ resourceId, threadId, runId, reason: terminalError });
    }
    await this.#session.finishAgentRun(
      reason,
      reason === 'aborted' ? { abortReason: this.#takeAbortReason(abortReason) } : undefined,
    );
    this.#memoryFailureAbort = false;
    this.#session.run.reset();
  }

  /**
   * Drop suspensions that a failed run can no longer resume. With `toolCallId`, only that
   * call's suspension is dropped: the stream reported a failure scoped to one tool call
   * (for example its own save failed) while the rest of the run is still live.
   */
  private retractFailedRunSuspensions({
    resourceId,
    threadId,
    runId,
    reason,
    toolCallId,
  }: {
    resourceId: string | undefined;
    threadId: string | undefined;
    runId: string | null;
    reason: string;
    toolCallId?: string;
  }): void {
    if (!resourceId || !threadId || !runId) return;

    if (toolCallId) {
      const suspension = this.#session.suspensions.get({ resourceId, threadId, runId, toolCallId });
      if (!suspension) return;
      this.#session.suspensions.delete({ resourceId, threadId, runId, toolCallId });
      this.emitSuspensionCancelled(suspension, reason);
      return;
    }

    for (const suspension of this.#session.suspensions.deleteForRun({ resourceId, threadId, runId })) {
      this.emitSuspensionCancelled(suspension, reason);
    }
  }

  private emitSuspensionCancelled(suspension: PendingSuspension, reason: string): void {
    this.#session.emit({
      type: 'tool_suspension_cancelled',
      resourceId: suspension.resourceId,
      threadId: suspension.threadId,
      runId: suspension.runId,
      toolCallId: suspension.toolCallId,
      toolName: suspension.toolName,
      reason,
    });
  }

  private async handleSubscribedStreamError(error: unknown, resourceId: string, threadId: string): Promise<void> {
    if (error instanceof Error && error.name === 'AbortError') {
      const abortReason = this.#takeAbortReason();
      await this.#session.finishAgentRun('aborted', abortReason ? { abortReason } : undefined);
    } else {
      const streamError = getErrorFromUnknown(error);
      this.#session.emit({ type: 'error', error: streamError });
      if (!(streamError instanceof AgentThreadLeaseLostError)) {
        this.retractFailedRunSuspensions({
          resourceId,
          threadId,
          runId: this.#session.run.getRunId(),
          reason: streamError.message,
        });
      }
      await this.#session.finishAgentRun('error');
    }
    this.#memoryFailureAbort = false;
    this.#session.stream.detach();
    this.#session.run.reset();
  }

  async processSubscribedThreadStream(subscription: AgentThreadSubscription<StreamChunk, true>): Promise<void> {
    const binding = this.#session.stream.getBinding({ subscription });
    if (!binding) return;
    const { resourceId, threadId } = binding;
    const agent = this.#session.stream.getAgent({ subscription }) ?? this.#machinery.getAgent();
    let currentRun: StreamState | undefined;
    let requestContext: RequestContext | undefined;
    let bailed = false;

    const consume = async (): Promise<void> => {
      for await (const chunk of subscription.stream) {
        if (bailed) return;
        if (!this.#session.stream.isCurrent({ subscription })) {
          subscription.unsubscribe();
          break;
        }

        if (chunk.type === 'thread-history') continue;

        const runId = ('runId' in chunk ? chunk.runId : undefined) ?? subscription.activeRunId();
        const abortedRunId = this.#session.stream.abortedRunId({ subscription });
        if (runId && runId === abortedRunId) continue;
        if (runId && abortedRunId) this.#session.stream.clearAbortedRun();

        if (!currentRun || !requestContext) {
          currentRun = this.createStreamState(threadId, resourceId);
          this.#session.run.nextOperation();
          this.#session.run.ensureAbortController();
          this.#session.run.setRunId({ runId });
          this.#session.run.setTraceId({ traceId: null });
          requestContext = await this.#machinery.buildRequestContext(subscription.__getCurrentRunRequestContext?.(), {
            threadId,
            resourceId,
            runId: runId ?? undefined,
            execution: true,
          });
          if (!this.#session.stream.isCurrent({ subscription })) break;
          this.#session.emit({ type: 'agent_start' });
        }

        if (chunk.type === 'start') {
          continue;
        }

        try {
          const streamResult = await this.processStreamChunk(currentRun, chunk, requestContext, agent);
          // A chunk can await storage; if this subscription was replaced meanwhile,
          // the session's run is the new thread's and must not be finished here.
          if (!this.#session.stream.isCurrent({ subscription })) {
            subscription.unsubscribe();
            break;
          }
          if (
            streamResult ||
            chunk.type === 'finish' ||
            chunk.type === 'error' ||
            chunk.type === 'abort' ||
            chunk.type === 'tripwire' ||
            chunk.type === 'tool-call-suspended'
          ) {
            // Finish the stream state before checking the chunk type: it emits the
            // `message_end` that closes the assistant message, which a turn ending in a
            // tool suspension needs as much as any other.
            const finished = streamResult ?? this.finishStreamState(currentRun);
            const suspended = chunk.type === 'tool-call-suspended' || finished.suspended || undefined;
            const aborted = chunk.type === 'abort';
            // A non-success terminal finish reason (e.g. a `claude-fable-5`
            // content-filter refusal) becomes an explicit error so the
            // run never silently stops without a visible terminal state.
            let isError = chunk.type === 'error';
            let terminalError: string | undefined;
            if (
              currentRun.terminalError &&
              !isError &&
              !aborted &&
              !this.#session.run.isAbortRequested() &&
              !suspended
            ) {
              isError = true;
              terminalError = currentRun.terminalError;
              this.#session.emit({
                type: 'error',
                error: new Error(currentRun.terminalError),
                finishReason: currentRun.terminalFinishReason,
              });
            }
            await this.finishSubscribedStreamRun({
              suspended,
              error: isError,
              aborted,
              resourceId: currentRun.resourceId,
              threadId: currentRun.threadId,
              terminalError,
              abortReason: aborted ? getString(getRecord(chunk.payload)?.reason) : undefined,
            });
            currentRun = undefined;
            // The subscription stays open between runs; release its per-run context.
            requestContext = undefined;
            if (aborted) {
              // The thread subscription remains live across runs. Ignore any
              // trailing chunks from the aborted run while continuing to drain
              // later signals on this same subscription.
              this.#session.stream.markAbortedRun({ subscription, runId: runId ?? null });
            }
          }
        } catch (error) {
          // A chunk can fail after this subscription was replaced (for example a
          // failed approval retry that outlived a thread switch): its error
          // belongs to the old binding and must not tear down the new one.
          if (!this.#session.stream.isCurrent({ subscription })) {
            subscription.unsubscribe();
            break;
          }
          await this.handleSubscribedStreamError(error, resourceId, threadId);
          currentRun = undefined;
          requestContext = undefined;
        }
      }
    };

    try {
      const bailGuard = new AbortController();
      try {
        const outcome = await Promise.race([
          consume(),
          abortDeadline(this.#session.run, bailGuard.signal, ABORT_STREAM_GRACE_MS),
        ]);
        bailed = outcome === abortBailed;
      } finally {
        bailGuard.abort();
      }

      // Graceful stream close without explicit terminal chunk.
      if (currentRun && this.#session.stream.isCurrent({ subscription })) {
        const streamResult = this.finishStreamState(currentRun);
        await this.finishSubscribedStreamRun({
          suspended: streamResult.suspended,
          resourceId: currentRun.resourceId,
          threadId: currentRun.threadId,
        });
        currentRun = undefined;
      }

      // A closed or hung subscription cannot observe later runs. Detach it so
      // the next message creates a fresh consumer. A persistent subscription
      // stays attached after an abort and continues draining later signals.
      if (
        (bailed || this.#session.stream.abortedRunId({ subscription })) &&
        this.#session.stream.isCurrent({ subscription })
      ) {
        this.#session.stream.detach();
      }
    } catch (error) {
      if (this.#session.stream.isCurrent({ subscription })) {
        await this.handleSubscribedStreamError(error, resourceId, threadId);
      }
    }
  }
}
