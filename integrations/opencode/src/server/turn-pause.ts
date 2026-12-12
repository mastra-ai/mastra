import { omEventFromChunk } from '@mastra/core/memory/om-events';
import type { ObservationalMemory, Role, StatusStore } from './contracts.js';
import { errorLine } from './status.js';

/**
 * How long blocking Observer and Reflector calls are skipped after one failed for good. OpenCode
 * already retried it inside `session.generate`, and the engine has no cooldown of its own.
 */
export const PAUSE_MS = 5 * 60 * 1000;

export interface ModelFailure {
  role: Role;
  error: string;
}

// A blocking call that failed for good. Background buffering reports `om_buffering_failed` and a
// cancelled call reports nothing, so both are left out.
function finalModelFailure(part: unknown): ModelFailure | undefined {
  if (typeof part !== 'object' || part === null) return undefined;
  const { type, data } = part as { type?: unknown; data?: unknown };
  if (typeof type !== 'string' || typeof data !== 'object' || data === null) return undefined;
  const event = omEventFromChunk({ type, data } as Parameters<typeof omEventFromChunk>[0]);
  if (event?.type !== 'om_observation_failed' && event?.type !== 'om_reflection_failed') return undefined;
  const raw = data as { retrying?: unknown; failureKind?: unknown };
  if (raw.retrying === true) return undefined;
  if (raw.failureKind !== 'observer-model' && raw.failureKind !== 'reflector-model') return undefined;
  return { role: raw.failureKind === 'observer-model' ? 'observer' : 'reflector', error: withoutRepeat(event.error) };
}

// The engine's `formatOmError` joins the wrapper's details and the cause's, so a failure reads `A: A`.
function withoutRepeat(text: string): string {
  for (let index = text.indexOf(': '); index !== -1; index = text.indexOf(': ', index + 1)) {
    if (text.slice(0, index) === text.slice(index + 2)) return text.slice(0, index);
  }
  return text;
}

/**
 * The session's status writer, noting final model failures while `capturing` is on. Background
 * work keeps the writer after the call returns, so set `capturing` only around `prepare()`.
 */
export function failureWatch(status: StatusStore, sessionID: string) {
  const writer = status.writer(sessionID);
  const watch = {
    capturing: false,
    failure: undefined as ModelFailure | undefined,
    writer: {
      async custom(part: unknown) {
        if (watch.capturing) watch.failure ??= finalModelFailure(part);
        await writer.custom(part);
      },
    },
  };
  return watch;
}

export type EngineStatus = Awaited<ReturnType<ObservationalMemory['getStatus']>>;

/** Whether `prepare()` could block: pending at the observation `blockAfter`, or observations at the reflection level. */
export function couldBlock(status: EngineStatus, reflectionBlockAt: number | undefined): boolean {
  const observationBlock = status.observationBlockAfter ?? status.threshold;
  const observationTokens = status.record.observationTokenCount ?? 0;
  return status.pendingTokens >= observationBlock || observationTokens >= (reflectionBlockAt ?? Infinity);
}

export function pauseMessage(until: number, failure: ModelFailure, timeZone: string): string {
  const time = new Date(until).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  });
  const agent = failure.role === 'observer' ? 'Observer' : 'Reflector';
  return (
    `Memory is paused until ${time} because the ${agent} model failed (${errorLine(failure.error)}). ` +
    `Check that model's provider settings and key; memory tries again after that time.`
  );
}
