import type { ObservationalMemory, Role, StatusStore } from './contracts.js';

/**
 * How long a session skips blocking Observer and Reflector calls after one failed for good.
 * OpenCode already retried that call inside `session.generate`, for up to about 84 s of backoff,
 * and the engine retries nothing after it and has no cooldown of its own: without a pause, every
 * step of a tool loop at the blocking threshold would wait through another failing cycle during a
 * provider outage. Five minutes covers a short outage without leaving memory off for long.
 */
export const PAUSE_MS = 5 * 60 * 1000;

/** A final model failure the engine absorbed during `prepare()`. */
export interface ModelFailure {
  role: Role;
  error: string;
}

/**
 * The failure a `data-om-*` part reports, when it is a blocking Observer or Reflector call that
 * failed for good. Background buffering reports `data-om-buffering-failed` instead and is left
 * out; a cancelled call reports nothing (observation-strategies/base.ts, reflector-runner.ts in
 * packages/memory/src/processors/observational-memory).
 * SWAP for the model path's type guard once it is exported from src/server/model.ts.
 */
export function finalModelFailure(part: unknown): ModelFailure | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const { type, data } = part as { type?: unknown; data?: Record<string, unknown> };
  if (type !== 'data-om-observation-failed' || data === undefined || data.retrying === true) return undefined;
  const role = data.failureKind === 'observer-model' ? 'observer' : data.failureKind === 'reflector-model' ? 'reflector' : undefined;
  if (role === undefined) return undefined;
  return { role, error: typeof data.error === 'string' ? withoutRepeat(data.error) : 'unknown error' };
}

/**
 * `text` without a repeated second half. The engine joins the details of its wrapper error and of
 * the cause with `: `, and the wrapper's message is already the cause's details, so a model
 * failure reads `A: A` (`formatOmError` in packages/memory/src/processors/observational-memory/error.ts).
 */
export function withoutRepeat(text: string): string {
  for (let index = text.indexOf(': '); index !== -1; index = text.indexOf(': ', index + 1)) {
    if (text.slice(0, index) === text.slice(index + 2)) return text.slice(0, index);
  }
  return text;
}

/**
 * The session's status writer, noting final model failures while `capturing` is on. Background
 * work keeps the writer after the call returns, so only parts written during `prepare()` count.
 */
export function failureWatch(status: StatusStore, sessionID: string) {
  const writer = status.writer(sessionID);
  const watch = {
    capturing: false,
    failure: undefined as ModelFailure | undefined,
    writer: {
      /** Forwards every part to the status store. */
      async custom(part: unknown) {
        if (watch.capturing) watch.failure ??= finalModelFailure(part);
        await writer.custom(part);
      },
    },
  };
  return watch;
}

/** What `om.getStatus` reports. */
export type EngineStatus = Awaited<ReturnType<ObservationalMemory['getStatus']>>;

/**
 * Whether `prepare()` could make a blocking model call in this state: unobserved messages at or
 * past the observation `blockAfter`, or observations at or past the reflection blocking level.
 * Below both, the engine only buffers and activates in the background, which a pause leaves
 * running; at or past `blockAfter` it does not buffer at all.
 */
export function couldBlock(status: EngineStatus, reflectionBlockAt: number): boolean {
  const observationBlock = status.observationBlockAfter ?? status.threshold;
  return status.pendingTokens >= observationBlock || (status.record.observationTokenCount ?? 0) >= reflectionBlockAt;
}

/** The one sentence the status shows while the session is paused, with the time in `timeZone`. */
export function pauseMessage(until: number, failure: ModelFailure, timeZone: string): string {
  const time = new Date(until).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  });
  const agent = failure.role === 'observer' ? 'Observer' : 'Reflector';
  return `Memory is paused until ${time} because the ${agent} model failed: ${failure.error}`;
}
