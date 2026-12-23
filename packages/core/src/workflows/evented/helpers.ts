/**
 * Helper functions for evented workflow execution.
 */

import { TripWire } from '../../agent/trip-wire';
import type { Mastra } from '../../mastra';
import { EntityType, SpanType, getOrCreateSpan } from '../../observability';
import type { AnySpan, TracingContext, TracingPolicy } from '../../observability';
import { MASTRA_AUTH_TOKEN_KEY } from '../../request-context';
import type { RequestContext } from '../../request-context';
import type { ProcessorArgs } from './workflow-event-processor';

/**
 * Returns a copy of a serialized request context without the framework-managed
 * bearer token. The token must never be persisted in durable snapshots (it is
 * only valid for the live request), matching DefaultExecutionEngine.serializeRequestContext.
 */
export function withoutAuthToken<T extends Record<string, any> | undefined>(requestContext: T): T {
  if (!requestContext || !(MASTRA_AUTH_TOKEN_KEY in requestContext)) {
    return requestContext;
  }
  const { [MASTRA_AUTH_TOKEN_KEY]: _authToken, ...rest } = requestContext;
  return rest as T;
}

export function restoreLiveRequestContext(
  stored: Record<string, unknown> | undefined,
  live: Record<string, unknown>,
): Record<string, unknown> {
  const restored = { ...withoutAuthToken(stored ?? live) };
  if (MASTRA_AUTH_TOKEN_KEY in live) restored[MASTRA_AUTH_TOKEN_KEY] = live[MASTRA_AUTH_TOKEN_KEY];
  return restored;
}

const NON_REDELIVERABLE = Symbol.for('mastra.evented.nonRedeliverable');

/**
 * Marks an error as deterministic (for example a throwing user callback), so the
 * evented processor fails the workflow on the first delivery instead of having
 * the transport redeliver the event and rerun the callback.
 */
export function markNonRedeliverable<T extends Error>(error: T): T {
  Object.defineProperty(error, NON_REDELIVERABLE, { value: true });
  return error;
}

export function isNonRedeliverable(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as any)[NON_REDELIVERABLE] === true;
}

/** Errors that rejected a run's start before its dispatch. Kept apart from the errors, so a frozen one counts too. */
const undispatchedErrors = new WeakSet<object>();

/**
 * Marks an error that rejected a run's start before its `workflow.start` event was published. No worker got the run,
 * so a caller that leaves the run's end to the workers has to end it itself. A non-object error cannot be marked.
 */
export function markUndispatched(error: unknown): void {
  if (typeof error === 'object' && error !== null) undispatchedErrors.add(error);
}

/** Whether `error` rejected a run's start before any worker got the run. See {@link markUndispatched}. */
export function isUndispatched(error: unknown): boolean {
  return typeof error === 'object' && error !== null && undispatchedErrors.has(error);
}

/**
 * Carries the run to fail when it can differ from the run of the event being handled:
 * a loop condition runs while handling its nested body's `workflow.end`.
 */
export class RunFailure extends Error {
  declare readonly run: Omit<ProcessorArgs, 'workflow'>;

  constructor(
    readonly error: Error,
    run: Omit<ProcessorArgs, 'workflow'>,
  ) {
    super(error.message, { cause: error });
    this.name = 'RunFailure';
    // Non-enumerable so loggers don't serialize the request context (auth token) and step results.
    Object.defineProperty(this, 'run', { value: run, enumerable: false });
  }
}

/**
 * Interface for tripwire chunks in the stream.
 * These chunks are emitted when a processor triggers a tripwire.
 */
export interface TripwireChunk {
  type: 'tripwire';
  payload: {
    reason: string;
    retry?: boolean;
    metadata?: unknown;
    processorId?: string;
  };
}

/**
 * Type guard to check if a chunk is a tripwire chunk.
 * @param chunk - The chunk to check
 * @returns True if the chunk is a TripwireChunk
 */
export function isTripwireChunk(chunk: unknown): chunk is TripwireChunk {
  return (
    chunk !== null && typeof chunk === 'object' && 'type' in chunk && chunk.type === 'tripwire' && 'payload' in chunk
  );
}

/**
 * Creates a TripWire error from a tripwire chunk.
 * @param chunk - The tripwire chunk from the stream
 * @returns A TripWire error instance
 */
export function createTripWireFromChunk(chunk: TripwireChunk): TripWire {
  const { payload } = chunk;
  return new TripWire(
    payload.reason || 'Agent tripwire triggered',
    {
      retry: payload.retry,
      metadata: payload.metadata,
    },
    payload.processorId,
  );
}

/**
 * Extracts text delta from a stream chunk, handling V1 vs V2 differences.
 *
 * V1 (AI SDK v4): Uses `chunk.textDelta` for raw text
 * V2 (AI SDK v5): Uses `chunk.payload.text` for normalized text
 *
 * @param chunk - The stream chunk
 * @param isV2Model - Whether this is a V2 model (uses normalized payload)
 * @returns The text delta string, or undefined if not a text-delta chunk
 */
export function getTextDeltaFromChunk(
  chunk: { type: string; textDelta?: string; payload?: { text?: string } },
  isV2Model: boolean,
): string | undefined {
  if (chunk.type !== 'text-delta') {
    return undefined;
  }
  return isV2Model ? chunk.payload?.text : chunk.textDelta;
}

/**
 * Parameters for resolving the current workflow state.
 */
export interface ResolveStateParams {
  /** State from a step result (highest priority). Uses `any` to accommodate various StepResult types. */
  stepResult?: unknown;
  /** State from all step results */
  stepResults?: { __state?: Record<string, unknown> };
  /** State passed directly */
  state?: Record<string, unknown>;
}

/**
 * Resolves the current workflow state from multiple potential sources.
 * Priority order: stepResult.__state > stepResults.__state > state > empty object
 *
 * @param params - The state sources to check
 * @returns The resolved state object
 */
export function resolveCurrentState(params: ResolveStateParams): Record<string, unknown> {
  const { stepResult, stepResults, state } = params;
  return (stepResult as any)?.__state ?? stepResults?.__state ?? state ?? {};
}

/**
 * Opens the WORKFLOW_RUN span of an evented run. `EventedRun.start()` opens it for its caller. The event
 * processor opens it for a run that reaches a worker without one (`startAsync()`, a scheduled fire).
 */
export function startWorkflowRunSpan({
  workflowId,
  runId,
  resourceId,
  ...options
}: {
  workflowId: string;
  runId: string;
  resourceId?: string;
  input: unknown;
  tracingPolicy?: TracingPolicy;
  tracingContext?: TracingContext;
  requestContext: RequestContext;
  mastra?: Mastra;
}) {
  return getOrCreateSpan({
    type: SpanType.WORKFLOW_RUN,
    outcome: null,
    name: `workflow run: '${workflowId}'`,
    entityType: EntityType.WORKFLOW_RUN,
    entityId: workflowId,
    entityName: workflowId,
    metadata: { resourceId, runId },
    ...options,
  });
}

/**
 * Ends the whole span tree of a canceled run. A step that ignores `abortSignal` keeps running, so the
 * engine may never unwind and no span in the tree would otherwise end.
 */
export function endCanceledRunSpan(span: AnySpan | undefined) {
  // Older observability implementations may only support end({ endTree: true }).
  const endTree = span?.endTree ?? span?.end;
  endTree?.call(span, {
    endTree: true,
    outcome: 'abort',
    stopReason: 'caller_cancelled',
    stopReasonContext: null,
    attributes: { status: 'canceled' },
  });
}
