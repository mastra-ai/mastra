import { withoutRunHookParts } from '@internal/core/durable';
import { getChunkProducedAt } from '../../stream/base/produced-at';
import { ChunkFrom } from '../../stream/types';
import type { ChunkType } from '../../stream/types';
import { AgentStreamEventTypes } from '../streams/constants';
import type { AgentStreamEvent } from '../streams/types';
import type { AgentAbortEventData, AgentErrorEventData, AgentFinishEventData } from './types';

/**
 * The `finish` chunk a reader yields for a run's `FINISH` event. The stream adapter yields it to the caller, and a
 * producer writes the same chunk to the thread of a produced stream.
 */
export function finishChunkOf<OUTPUT = undefined>(runId: string, data: AgentFinishEventData): ChunkType<OUTPUT> {
  const steps = data.output?.steps;
  return {
    type: 'finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      output: Array.isArray(steps) ? { ...data.output, steps: steps.map(withoutRunHookParts) } : data.output,
      stepResult: data.stepResult,
      ...(data.messages ? { messages: data.messages } : {}),
      ...(data.textRewritten ? { textRewritten: true } : {}),
      ...(data.stopCause ? { stopCause: data.stopCause } : {}),
    },
  } as ChunkType<OUTPUT>;
}

/** The `abort` chunk a reader yields before the `finish` of an aborted run. */
export function abortChunkOf<OUTPUT = undefined>(runId: string, reason?: string): ChunkType<OUTPUT> {
  return {
    type: 'abort',
    runId,
    from: ChunkFrom.AGENT,
    payload: reason === undefined ? {} : { reason },
  } as ChunkType<OUTPUT>;
}

/**
 * The `finish` data of a run's `ABORT` event, which announces an abort decided outside the run's steps (a canceled
 * parked run) and carries no finish of its own.
 */
export function abortFinishDataOf(data: AgentAbortEventData): AgentFinishEventData {
  return {
    output: {
      text: data.text,
      steps: data.steps,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    } as AgentFinishEventData['output'],
    stepResult: { reason: 'abort', warnings: [], isContinued: false },
  };
}

/** The error a reader reports for a run's `ERROR` event, rebuilt from the fields that crossed the pubsub. */
export function errorOfEvent(data: AgentErrorEventData): Error & { id?: string } {
  const error: Error & { id?: string } = new Error(data.error.message);
  error.name = data.error.name;
  if (data.error.id) error.id = data.error.id;
  if (data.error.stack) error.stack = data.error.stack;
  const { status, code, expose } = data.error;
  if (status !== undefined) Object.assign(error, { status });
  if (code !== undefined) Object.assign(error, { code });
  if (expose !== undefined) Object.assign(error, { expose });
  return error;
}

/**
 * The thread parts of a produced stream that one run-stream event stands for, in order. They are what the stream
 * adapter yields to a reader for the same event, so a follower of a produced run reads what a relayed one would, apart
 * from the reader-side differences the produced mode declares (no log index, no reshaped usage, no synthesized calls).
 * Events that carry no part of their own (iteration and step bookkeeping, suspension, ownership) map to nothing.
 */
export function threadPartsOfEvent(event: { type: string; runId: string; data: unknown }): unknown[] {
  switch (event.type) {
    case AgentStreamEventTypes.CHUNK:
      return [withoutResponseMessagesDiff(event.data)];
    case AgentStreamEventTypes.STEP_START:
      return event.data && typeof event.data === 'object' && 'type' in event.data ? [event.data] : [];
    case AgentStreamEventTypes.FINISH: {
      const data = event.data as AgentFinishEventData;
      const finish = finishChunkOf(event.runId, data);
      return data.stepResult?.reason === 'abort'
        ? [abortChunkOf(event.runId, data.stepResult.abortReason), finish]
        : [finish];
    }
    case AgentStreamEventTypes.ERROR: {
      const data = event.data as AgentErrorEventData;
      // A rejected delivery fails the caller's stream instead of yielding a part; followers get the run's end only.
      if (data.delivery === 'reject') return [];
      return [{ type: 'error', runId: event.runId, from: ChunkFrom.AGENT, payload: { error: errorOfEvent(data) } }];
    }
    case AgentStreamEventTypes.ABORT:
      return [
        abortChunkOf(event.runId),
        finishChunkOf(event.runId, abortFinishDataOf(event.data as AgentAbortEventData)),
      ];
    default:
      return [];
  }
}

/** When the part of `event` was produced: the event's own stamp, then the chunk's. */
export function producedAtOfEvent(event: Pick<AgentStreamEvent, 'producedAt' | 'data'>): number | undefined {
  return event.producedAt ?? getChunkProducedAt(event.data);
}

/**
 * A `step-finish` without the response-message diff. Only a reader that holds the producer's cursor can apply a diff,
 * and the diff carries tool results no output processor ran over (only `processToolResult` rewrites reach it).
 */
function withoutResponseMessagesDiff(chunk: unknown): unknown {
  const typed = chunk as { type?: string; payload?: Record<string, unknown> } | null | undefined;
  if (typed?.type !== 'step-finish' || !typed.payload || !('_durableResponseMessagesDiff' in typed.payload)) {
    return chunk;
  }
  const { _durableResponseMessagesDiff: _diff, ...payload } = typed.payload;
  return { ...typed, payload };
}
