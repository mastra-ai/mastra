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
 * Looks where a chunk keeps errors: `payload.error`, `payload.metadata.error` (a failed workflow's, a processor
 * rejection's), a finish's failed tool calls and rejected steps in `payload.output.steps[]`, and the chunk's own
 * `error` on an AI SDK v4 error part, which a sub-agent on a v1 model streams. Only a finish or step-finish holds a
 * step summary in `payload.output`; elsewhere it is a tool's or a step's own value. Never mutates the chunk.
 */
function withPublicErrors<T>(chunk: T, rewrites: (error: unknown) => boolean): T {
  if (!chunk || typeof chunk !== 'object') return chunk;
  const { type, payload } = chunk as { type?: unknown; payload?: unknown };
  const publicChunk = type === 'error' ? withPublicError(chunk, rewrites) : chunk;
  if (!payload || typeof payload !== 'object') return publicChunk;
  let publicPayload = withPublicError(payload as Record<string, unknown>, rewrites);
  publicPayload = withField(publicPayload, 'metadata', withPublicError(publicPayload.metadata, rewrites));
  if (type === 'finish' || type === 'step-finish') {
    publicPayload = withField(publicPayload, 'output', withPublicStepErrors(publicPayload.output, rewrites));
  }
  return publicPayload === payload ? publicChunk : { ...publicChunk, payload: publicPayload };
}

function withPublicError<T>(holder: T, rewrites: (error: unknown) => boolean): T {
  if (!holder || typeof holder !== 'object') return holder;
  const { error } = holder as { error?: unknown };
  return rewrites(error) ? { ...holder, error: toPersistedErrorIdentity(error) } : holder;
}

/** A step summary's failed tool calls (`content[]` tool errors) and a rejected step's `tripwire.metadata.error`. */
function withPublicStepErrors(output: unknown, rewrites: (error: unknown) => boolean): unknown {
  const steps = (output as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return output;
  let changed = false;
  const publicSteps = steps.map(step => {
    if (!step || typeof step !== 'object') return step;
    const { content, tripwire } = step as { content?: unknown; tripwire?: unknown };
    let publicStep = step as object;
    if (Array.isArray(content)) {
      const publicContent = content.map(part =>
        (part as { type?: unknown } | null)?.type === 'tool-error' ? withPublicError(part, rewrites) : part,
      );
      if (publicContent.some((part, index) => part !== content[index])) {
        publicStep = withStepField(publicStep, 'content', publicContent);
      }
    }
    if (tripwire && typeof tripwire === 'object') {
      const fields = tripwire as Record<string, unknown>;
      const publicTripwire = withField(fields, 'metadata', withPublicError(fields.metadata, rewrites));
      if (publicTripwire !== tripwire) publicStep = withStepField(publicStep, 'tripwire', publicTripwire);
    }
    if (publicStep !== step) changed = true;
    return publicStep;
  });
  return changed ? { ...(output as object), steps: publicSteps } : output;
}

/** A copy of `step` with `field` replaced, keeping its prototype so a step result's getters (`text`) still work. */
function withStepField(step: object, field: string, value: unknown): object {
  return Object.assign(Object.create(Object.getPrototypeOf(step)), step, { [field]: value });
}

function withField(holder: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return value === holder[field] ? holder : { ...holder, [field]: value };
}
