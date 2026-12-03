import { TransformStream } from 'node:stream/web';
import { toPersistedErrorIdentity } from '../error';

/**
 * A sub-agent's or nested workflow's chunk, as the framework forwards it into a tool's writer, with its errors
 * in their public form (`toPersistedErrorIdentity`), the one history saves. The `tool-output` carrying it fans
 * out to clients, thread subscribers and, on a durable run, other processes. A provider error otherwise carries
 * the whole model request, and a durable child's error arrives as plain data with its stack, so every error is
 * rewritten whatever its form; a string stays as is. The child's own run keeps its raw error.
 */
export function toPublicForwardedChunk<T>(chunk: T): T {
  return withPublicErrors(chunk, error => !!error && typeof error === 'object');
}

/** {@link toPublicForwardedChunk} for every chunk of a forwarded stream. */
export function publicForwardedChunks<T>(): TransformStream<T, T> {
  return new TransformStream({ transform: (chunk, controller) => controller.enqueue(toPublicForwardedChunk(chunk)) });
}

/**
 * A value a tool writes, with only its live errors in their public form: an app forwarding its own sub-agent
 * call hands over `Error` instances. Any other value is the tool's own plain data and is written as is,
 * whatever its shape.
 */
export function withPublicLiveErrors<T>(value: T): T {
  return withPublicErrors(value, error => error instanceof Error);
}

/**
 * Looks where a chunk keeps errors: `payload.error`, a failed workflow's `payload.metadata.error`, and a
 * finish's failed tool calls in `payload.output.steps[].content[]`. Never mutates the chunk.
 */
function withPublicErrors<T>(chunk: T, rewrites: (error: unknown) => boolean): T {
  if (!chunk || typeof chunk !== 'object') return chunk;
  const { payload } = chunk as { payload?: unknown };
  if (!payload || typeof payload !== 'object') return chunk;
  let publicPayload = withPublicError(payload as Record<string, unknown>, rewrites);
  publicPayload = withField(publicPayload, 'metadata', withPublicError(publicPayload.metadata, rewrites));
  publicPayload = withField(publicPayload, 'output', withPublicStepErrors(publicPayload.output, rewrites));
  return publicPayload === payload ? chunk : { ...chunk, payload: publicPayload };
}

function withPublicError<T>(holder: T, rewrites: (error: unknown) => boolean): T {
  if (!holder || typeof holder !== 'object') return holder;
  const { error } = holder as { error?: unknown };
  return rewrites(error) ? { ...holder, error: toPersistedErrorIdentity(error) } : holder;
}

function withPublicStepErrors(output: unknown, rewrites: (error: unknown) => boolean): unknown {
  const steps = (output as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return output;
  let changed = false;
  const publicSteps = steps.map(step => {
    const content = (step as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) return step;
    const publicContent = content.map(part =>
      (part as { type?: unknown } | null)?.type === 'tool-error' ? withPublicError(part, rewrites) : part,
    );
    if (publicContent.every((part, index) => part === content[index])) return step;
    changed = true;
    return { ...step, content: publicContent };
  });
  return changed ? { ...(output as object), steps: publicSteps } : output;
}

function withField(holder: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return value === holder[field] ? holder : { ...holder, [field]: value };
}
