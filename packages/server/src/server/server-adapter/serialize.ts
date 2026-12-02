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
 * loop attaches adds the stack and cause. A string error is sent as is. Chunks that wrap a sub-agent's or
 * nested workflow's chunk are walked, so its errors get the same form. The chunk itself is never mutated.
 */
function withPublicErrors(chunk: unknown): unknown {
  if (!chunk || typeof chunk !== 'object') return chunk;
  const { type, payload } = chunk as { type?: unknown; payload?: unknown };
  // A tool's own streamed value is not a chunk and is sent as written.
  if (typeof type !== 'string' || !payload || typeof payload !== 'object') return chunk;
  const fields = payload as Record<string, unknown>;
  const publicFields = publicPayload(type, fields);
  return publicFields === fields ? chunk : { ...chunk, payload: publicFields };
}

function publicPayload(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  // Execution events carry the wrapped chunk as their whole payload.
  if (type.startsWith('agent-execution-event-') || type.startsWith('workflow-execution-event-')) {
    return withPublicErrors(payload) as Record<string, unknown>;
  }
  const nestedField = NESTED_CHUNK_FIELD[type];
  if (nestedField) {
    const nested = payload[nestedField];
    // Only a framework chunk is walked. A tool's own written value (from USER) is sent as written.
    return isFrameworkChunk(nested) ? withField(payload, nestedField, withPublicErrors(nested)) : payload;
  }
  if (type === 'workflow-finish') return withField(payload, 'metadata', withPublicError(payload.metadata));
  if (type === 'finish' || type === 'step-finish') {
    return withField(payload, 'output', withPublicStepErrors(payload.output));
  }
  return withPublicError(payload);
}

/** Sources whose nested chunks come from the framework: a sub-agent, nested workflow, network or system. */
const FRAMEWORK_CHUNK_SOURCES = new Set(['AGENT', 'WORKFLOW', 'NETWORK', 'SYSTEM']);

/** A nested chunk is the framework's when it names a framework source or is itself a wrapper chunk. */
function isFrameworkChunk(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { from, type } = value as { from?: unknown; type?: unknown };
  if (typeof from === 'string' && FRAMEWORK_CHUNK_SOURCES.has(from)) return true;
  return typeof type === 'string' && type in NESTED_CHUNK_FIELD;
}

/** `holder.error` in its public form; any other holder is returned as is. */
function withPublicError<T>(holder: T): T {
  if (!holder || typeof holder !== 'object') return holder;
  const { error } = holder as { error?: unknown };
  if (!error || typeof error !== 'object') return holder;
  return { ...holder, error: toPersistedErrorIdentity(error) };
}

/** A finish chunk's `output.steps[].content[]` keeps each step's failed tool calls, error included. */
function withPublicStepErrors(output: unknown): unknown {
  if (!output || typeof output !== 'object') return output;
  const { steps } = output as { steps?: unknown };
  if (!Array.isArray(steps)) return output;
  let changed = false;
  const publicSteps = steps.map(step => {
    const content = (step as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) return step;
    const publicContent = content.map(part =>
      (part as { type?: unknown } | null)?.type === 'tool-error' ? withPublicError(part) : part,
    );
    if (publicContent.every((part, index) => part === content[index])) return step;
    changed = true;
    return { ...step, content: publicContent };
  });
  return changed ? { ...output, steps: publicSteps } : output;
}

function withField(payload: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return value === payload[field] ? payload : { ...payload, [field]: value };
}
