import { MastraError } from '../../error';
import type { PubSub } from '../../events/pubsub';
import { currentRunGeneration } from '../../storage/run-fencing';
import { getChunkProducedAt } from '../../stream/base/produced-at';
import { ChunkFrom } from '../../stream/types';
import type { ChunkType, DataChunkType, StepStartPayload } from '../../stream/types';
// TODO: move these event payload types into streams/types once their durable
// step-result dependencies move with them.
import type {
  AgentAbortEventData,
  AgentErrorEventData,
  AgentFinishEventData,
  AgentIterationCompleteEventData,
  AgentStepFinishEventData,
  AgentSuspendedEventData,
} from '../durable/types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from './constants';
import type { AgentStreamEvent } from './types';

/**
 * Tags a run's stream event with the claim generation of the execution
 * publishing it, read from the run fence scope unless the caller passes it.
 */
function generationTag(runId: string, generation?: number): { generation?: number } {
  const tagged = generation ?? currentRunGeneration(runId);
  return tagged === undefined ? {} : { generation: tagged };
}

/**
 * What the producer of a chunk tells its readers about structured output, and whether the chunk stays off a produced
 * thread stream, as fields of the chunk's event. Marks on the chunk object itself would not survive a pubsub that
 * serializes.
 */
export type ChunkEventStructuredOutputMarks = Pick<
  AgentStreamEvent,
  'structuredOutputBuilt' | 'objectResultRaw' | 'structuredOutputError' | 'notForThread'
>;

/**
 * Helper to emit a chunk event to pubsub
 * @param pubsub - The transport of the run's stream
 * @param runId - The run whose stream topic gets the chunk
 * @param chunk - The chunk to publish
 * @param outputProcessed - The chunk already ran through the run's output processors
 * @param structuredOutputMarks - Structured-output facts about the chunk, spread onto the event
 */
export async function emitChunkEvent<OUTPUT = undefined>(
  pubsub: PubSub,
  runId: string,
  chunk: ChunkType<OUTPUT> | DataChunkType,
  outputProcessed?: boolean,
  structuredOutputMarks?: ChunkEventStructuredOutputMarks,
): Promise<void> {
  const topic = AGENT_STREAM_TOPIC(runId);
  await pubsub.publish(topic, {
    type: AgentStreamEventTypes.CHUNK,
    runId,
    data: chunk,
    // The chunk crosses the pubsub as JSON; keep when it was produced.
    producedAt: getChunkProducedAt(chunk) ?? Date.now(),
    ...(outputProcessed ? { outputProcessed } : {}),
    ...structuredOutputMarks,
    ...generationTag(runId),
  });
}

/**
 * Announce that the execution with `generation` claimed the run, so the run's
 * stream consumers drop what older executions still publish from here on.
 *
 * Readers only learn a generation from events they see. Without this marker,
 * a reader's floor would rise only at the new execution's first event, which
 * comes after rehydration and the first model call. Until then, an execution
 * that stalled past its claim and resumed keeps publishing: it only learns it
 * was superseded at its next heartbeat or step check, so `fencePubSub` doesn't
 * stop it yet. Its chunks would reach readers, and its `finish` would end their
 * streams before the new execution's answer arrives.
 *
 * Published on the run's stream topic, not a separate one, so it is ordered
 * against the chunks around it and replayed to readers that reconnect from an
 * offset. Readers swallow it and never forward it as a chunk. Readers that
 * reconnect past it read the claim's generation from storage instead.
 */
export async function emitOwnershipClaimedEvent(
  pubsub: PubSub,
  runId: string,
  generation: number,
  supersededFrom?: number,
): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.OWNERSHIP_CLAIMED,
    runId,
    data: supersededFrom === undefined ? {} : { supersededFrom },
    generation,
  });
}

/** Mark an execution attempt before it can produce any chunks. */
export async function emitIterationStartEvent(pubsub: PubSub, runId: string, stepIndex: number): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.ITERATION_START,
    runId,
    data: {},
    stepIndex,
    ...generationTag(runId),
  });
}

/**
 * Helper to emit a step start event to pubsub.
 * The stream-adapter consumer enqueues this event's `data` verbatim as a
 * stream chunk, so it must match the canonical `step-start` `ChunkType` the
 * regular (non-durable) engine emits — `{ type, runId, from, payload }`.
 * Chunk consumers destructure `chunk.payload` (e.g. the `@mastra/ai-sdk`
 * chunk converter), so emitting the fields flat at the top level instead
 * crashes every durable `stream()`/`observe()` consumer with
 * "Cannot destructure property 'messageId' of 'chunk.payload'".
 */
export async function emitStepStartEvent(
  pubsub: PubSub,
  runId: string,
  data: {
    stepId?: string;
    messageId?: string;
    startedAt?: StepStartPayload['startedAt'];
    modelId?: StepStartPayload['modelId'];
    provider?: StepStartPayload['provider'];
    request?: StepStartPayload['request'];
    warnings?: StepStartPayload['warnings'];
    backgroundResultTaskIds?: StepStartPayload['backgroundResultTaskIds'];
  },
  outputProcessed?: boolean,
): Promise<void> {
  await publishStepStartChunk(pubsub, runId, createStepStartChunk(runId, data), outputProcessed);
}

/**
 * Build the `step-start` chunk `emitStepStartEvent` publishes, so a producer
 * can run it through output processors before publishing it.
 */
export function createStepStartChunk(
  runId: string,
  data: Parameters<typeof emitStepStartEvent>[2],
): Extract<ChunkType, { type: 'step-start' }> {
  return {
    type: 'step-start',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      ...data,
      // Mirror the regular engine's defaults (`request: request || {}`,
      // `warnings: warnings || []` in the agentic-execution llm step).
      request: data.request ?? {},
      warnings: data.warnings ?? [],
    },
  };
}

/**
 * Publish a `step-start` chunk. `outputProcessed` marks a chunk the producer
 * already ran through output processors, so consumers don't run them again.
 * `structuredOutputNullToUndefined` says whether the step's model answers omitted optional fields with
 * `null`. A run with structured output always says so, so readers can tell it from a step an earlier
 * version recorded without that decision.
 */
export async function publishStepStartChunk(
  pubsub: PubSub,
  runId: string,
  chunk: ChunkType,
  outputProcessed?: boolean,
  stepIndex?: number,
  structuredOutputNullToUndefined?: boolean,
): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.STEP_START,
    runId,
    data: chunk,
    ...(stepIndex === undefined ? {} : { stepIndex }),
    ...(outputProcessed ? { outputProcessed } : {}),
    ...(structuredOutputNullToUndefined === undefined ? {} : { structuredOutputNullToUndefined }),
    ...generationTag(runId),
  });
}

/**
 * Helper to emit a step finish event to pubsub
 */
export async function emitStepFinishEvent(
  pubsub: PubSub,
  runId: string,
  data: AgentStepFinishEventData,
): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.STEP_FINISH,
    runId,
    data,
    ...generationTag(runId),
  });
}

/**
 * Helper to emit a finish event to pubsub
 */
export async function emitFinishEvent(pubsub: PubSub, runId: string, data: AgentFinishEventData): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.FINISH,
    runId,
    data,
    ...generationTag(runId),
  });
}

/**
 * The fields of an error that cross the pubsub in an `ERROR` event: identity, message, and the HTTP-style
 * `status`, `code` and `expose` a server uses to tell a refusal from a crash.
 */
export function errorEventFieldsOf(error: Error): AgentErrorEventData['error'] {
  const { status, code, expose } = error as { status?: unknown; code?: unknown; expose?: unknown };
  return {
    ...(error instanceof MastraError ? { id: error.id } : {}),
    name: error.name,
    message: error.message,
    ...(typeof status === 'number' ? { status } : {}),
    ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    ...(typeof expose === 'boolean' ? { expose } : {}),
  };
}

/**
 * Helper to emit an error event to pubsub
 */
export async function emitErrorEvent(
  pubsub: PubSub,
  runId: string,
  error: Error,
  generation?: number,
  delivery?: AgentErrorEventData['delivery'],
): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.ERROR,
    runId,
    data: {
      // stack intentionally omitted — avoid leaking internals through external pubsub
      error: errorEventFieldsOf(error),
      ...(delivery ? { delivery } : {}),
    },
    ...generationTag(runId, generation),
  });
}

/**
 * Helper to emit a suspended event to pubsub
 */
export async function emitSuspendedEvent(pubsub: PubSub, runId: string, data: AgentSuspendedEventData): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.SUSPENDED,
    runId,
    data,
    ...generationTag(runId),
  });
}

/**
 * Helper to emit an abort event to pubsub
 */
export async function emitAbortEvent(pubsub: PubSub, runId: string, data: AgentAbortEventData): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.ABORT,
    runId,
    data,
    ...generationTag(runId),
  });
}

/**
 * Helper to emit an iteration-complete event to pubsub
 */
export async function emitIterationCompleteEvent(
  pubsub: PubSub,
  runId: string,
  data: AgentIterationCompleteEventData,
): Promise<void> {
  await pubsub.publish(AGENT_STREAM_TOPIC(runId), {
    type: AgentStreamEventTypes.ITERATION_COMPLETE,
    runId,
    data,
    ...generationTag(runId),
  });
}
