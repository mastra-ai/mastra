import { toPersistedErrorIdentity } from '@mastra/core/error';
import { safeStringify } from '@mastra/core/utils';

export type SerializedStreamChunk = { ok: true; json: string } | { ok: false; error: Error };

/** Chunks marked by {@link shareStreamChunk}, with their JSON once the first stream serializes them. */
const sharedChunks = new WeakMap<object, SerializedStreamChunk | undefined>();

/**
 * Mark a chunk that is enqueued, unchanged, on several streams so it is
 * serialized once instead of once per stream. The chunk must not be mutated
 * afterwards: every stream receives the JSON of its first serialization.
 */
export function shareStreamChunk<T extends object>(chunk: T): T {
  if (!sharedChunks.has(chunk)) sharedChunks.set(chunk, undefined);
  return chunk;
}

/**
 * Serializes a stream chunk to JSON for wire transport.
 *
 * Stream chunks can contain values that plain `JSON.stringify` throws on
 * (e.g. BigInt produced by zod coercions/transforms in structuredOutput
 * schemas, or circular references) — `safeStringify` handles those. A single
 * bad chunk must never kill the whole stream — Studio relies on later chunks
 * (`workflow-step-result`, `workflow-finish`) to render run state.
 *
 * Returns `{ ok: false, error }` if the chunk cannot be serialized at all
 * (e.g. a throwing getter/toJSON) — callers should log the error, skip the
 * chunk, and keep streaming.
 */
export function serializeStreamChunk(chunk: unknown): SerializedStreamChunk {
  const shared = typeof chunk === 'object' && chunk !== null && sharedChunks.has(chunk);
  if (shared) {
    const serialized = sharedChunks.get(chunk);
    if (serialized) return serialized;
  }
  let serialized: SerializedStreamChunk;
  try {
    serialized = { ok: true, json: safeStringify(withPublicErrors(chunk)) };
  } catch (error) {
    serialized = { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
  if (shared) sharedChunks.set(chunk as object, serialized);
  return serialized;
}

/** Chunks that wrap another agent's or workflow's chunk, and the payload field holding it. */
const NESTED_CHUNK_FIELD: Record<string, string> = {
  'tool-output': 'output',
  'workflow-step-output': 'output',
  'background-task-output': 'payload',
};

/**
 * Errors leave the server only in their public form, the one history saves (`toPersistedErrorIdentity`):
 * name, message, Mastra error codes and the provider's own facts. A provider error otherwise carries the
 * whole model request (system prompt, conversation, tool schemas) and its URL, and the `toJSON` the agent
 * loop attaches adds the stack and cause. A string error is sent as is. The chunk itself is never mutated.
 *
 * A tool writes its own values and forwards a sub-agent's or nested workflow's chunks through the same
 * writer, so a nested chunk's shape says nothing about who wrote it. Inside a nested chunk, only a live
 * `Error` is rewritten: a tool's own plain value is sent as written, whatever its shape. Core forwards a
 * child's errors in their public form, durable ones included; this covers a live `Error` any other path
 * hands over.
 */
function withPublicErrors(chunk: unknown, nested = false, above?: WeakSet<object>): unknown {
  // A chunk already walked above this one is a cycle in a tool's own value; `safeStringify` marks it.
  if (!chunk || typeof chunk !== 'object' || above?.has(chunk)) return chunk;
  const { type, payload } = chunk as { type?: unknown; payload?: unknown };
  // An AI SDK v4 error part, as an agent on a v1 model streams it, keeps its error on the chunk itself.
  if (type === 'error' && payload === undefined) return withPublicError(chunk, nested);
  // A tool's own streamed value is not a chunk and is sent as written.
  if (typeof type !== 'string' || !payload || typeof payload !== 'object') return chunk;
  const fields = payload as Record<string, unknown>;
  const publicFields = publicPayload(chunk, type, fields, nested, above);
  return publicFields === fields ? chunk : { ...chunk, payload: publicFields };
}

function publicPayload(
  chunk: object,
  type: string,
  payload: Record<string, unknown>,
  nested: boolean,
  above: WeakSet<object> | undefined,
): Record<string, unknown> {
  // Execution events carry the wrapped chunk as their whole payload.
  if (type.startsWith('agent-execution-event-') || type.startsWith('workflow-execution-event-')) {
    return withPublicErrors(payload, nested, (above ?? new WeakSet()).add(chunk)) as Record<string, unknown>;
  }
  const nestedField = NESTED_CHUNK_FIELD[type];
  if (nestedField) {
    return withField(
      payload,
      nestedField,
      withPublicErrors(payload[nestedField], true, (above ?? new WeakSet()).add(chunk)),
    );
  }
  // A failed workflow, or a processor rejecting a run, keeps the error in its metadata.
  if (type === 'workflow-finish' || type === 'tripwire') {
    return withField(payload, 'metadata', withPublicError(payload.metadata, nested));
  }
  if (type === 'finish' || type === 'step-finish') {
    return withField(payload, 'output', withPublicStepErrors(payload.output, nested));
  }
  return withPublicError(payload, nested);
}

/** `holder.error` in its public form; any other holder is returned as is. Nested, only a live `Error` counts. */
function withPublicError<T>(holder: T, nested: boolean): T {
  if (!holder || typeof holder !== 'object') return holder;
  const { error } = holder as { error?: unknown };
  if (!error || typeof error !== 'object' || (nested && !(error instanceof Error))) return holder;
  return { ...holder, error: toPersistedErrorIdentity(error) };
}

/** A finish chunk's `output.steps[]`: each step's failed tool calls in `content[]` and a rejected step's `tripwire`. */
function withPublicStepErrors(output: unknown, nested: boolean): unknown {
  if (!output || typeof output !== 'object') return output;
  const { steps } = output as { steps?: unknown };
  if (!Array.isArray(steps)) return output;
  let changed = false;
  const publicSteps = steps.map(step => {
    if (!step || typeof step !== 'object') return step;
    const { content, tripwire } = step as { content?: unknown; tripwire?: unknown };
    let publicStep = step as Record<string, unknown>;
    if (Array.isArray(content)) {
      const publicContent = content.map(part =>
        (part as { type?: unknown } | null)?.type === 'tool-error' ? withPublicError(part, nested) : part,
      );
      if (publicContent.some((part, index) => part !== content[index])) {
        publicStep = { ...publicStep, content: publicContent };
      }
    }
    if (tripwire && typeof tripwire === 'object') {
      const fields = tripwire as Record<string, unknown>;
      publicStep = withField(
        publicStep,
        'tripwire',
        withField(fields, 'metadata', withPublicError(fields.metadata, nested)),
      );
    }
    if (publicStep !== step) changed = true;
    return publicStep;
  });
  return changed ? { ...output, steps: publicSteps } : output;
}

function withField(payload: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return value === payload[field] ? payload : { ...payload, [field]: value };
}
