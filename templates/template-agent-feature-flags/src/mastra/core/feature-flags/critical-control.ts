import { z } from 'zod';
import type { CriticalFlag } from './flag-definitions.ts';
import type { FlagSubject } from './resolver.ts';

// Critical controls are deliberately excluded from ordinary execution snapshots and exposure.
export const criticalReasons = [
  'permit',
  'kill-switch-active',
  'not-required',
  'provider-unavailable',
  'unsupported',
  'provider-error',
  'timeout',
  'missing',
  'invalid-value',
  'stale',
  'cancelled',
] as const;
export type CriticalReason = (typeof criticalReasons)[number];
export const protectedStopSchema = z.strictObject({
  status: z.literal('stopped'),
  code: z.enum(['kill-switch-active', 'kill-switch-unavailable']),
  reason: z.enum(criticalReasons).exclude(['permit', 'not-required']),
});
export type ProtectedStop = z.infer<typeof protectedStopSchema>;
export type CriticalFailure = Exclude<CriticalReason, 'permit' | 'kill-switch-active' | 'not-required'>;
const criticalFailures: readonly CriticalFailure[] = [
  'provider-unavailable',
  'unsupported',
  'provider-error',
  'timeout',
  'missing',
  'invalid-value',
  'stale',
  'cancelled',
];

/** Remote permit evidence and the monotonic timestamps used to assess its freshness. */
export interface CriticalObservation {
  readonly mode: 'remote' | 'unsupported';
  // Application monotonic timestamps, never the provider's wall-clock evaluation time.
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly value?: boolean;
  readonly failure?: CriticalFailure;
}

export interface CriticalFlagProvider {
  evaluateCritical(subject: FlagSubject, options: { key: string; signal: AbortSignal }): Promise<CriticalObservation>;
}

export interface CriticalPolicy {
  readonly requestTimeoutMs: number;
  readonly maxAgeMs: number;
}

/** Records whether a protected execution may proceed, the reason and the boundary checked. */
export interface CriticalAdmission {
  readonly outcome: 'allowed' | 'stopped' | 'uncertain' | 'skipped';
  readonly reason: CriticalReason;
  readonly mode: 'remote' | 'unsupported' | 'skipped';
  readonly boundary: 'entry' | 'checkpoint';
  readonly durationMs: number;
}

function positiveMilliseconds(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 60_000 ? parsed : fallback;
}

/** Reads the request timeout and maximum acceptable observation age, in milliseconds. */
export function criticalPolicyFromEnvironment(env: NodeJS.ProcessEnv = process.env): CriticalPolicy {
  return Object.freeze({
    requestTimeoutMs: positiveMilliseconds(
      env.CRITICAL_REQUEST_TIMEOUT_MS ?? env.BETA_CRITICAL_REQUEST_TIMEOUT_MS,
      1_000,
    ),
    maxAgeMs: positiveMilliseconds(env.CRITICAL_MAX_AGE_MS ?? env.BETA_CRITICAL_MAX_AGE_MS, 1_500),
  });
}

export interface CriticalCheckOptions {
  readonly signal?: AbortSignal;
  readonly boundary?: CriticalAdmission['boundary'];
}

/**
 * Requires a fresh remote true within the configured deadline. A denial or uncertain observation
 * blocks the protected operation.
 */
export async function checkCriticalAdmission(
  flag: CriticalFlag,
  provider: CriticalFlagProvider | undefined,
  subject: FlagSubject,
  {
    policy = criticalPolicyFromEnvironment(),
    nowMs = () => performance.now(),
    signal,
    boundary = 'checkpoint',
  }: CriticalCheckOptions & { policy?: CriticalPolicy; nowMs?: () => number } = {},
): Promise<CriticalAdmission> {
  const started = nowMs();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: CriticalReason = 'provider-unavailable';
  let permitStartedAt = started;
  let mode: CriticalAdmission['mode'] = 'unsupported';
  let cancel: (() => void) | undefined;
  try {
    if (signal?.aborted) {
      reason = 'cancelled';
    } else if (provider && typeof provider.evaluateCritical !== 'function') {
      reason = 'unsupported';
    } else if (provider) {
      if (
        !Number.isFinite(policy.requestTimeoutMs) ||
        policy.requestTimeoutMs <= 0 ||
        !Number.isFinite(policy.maxAgeMs) ||
        policy.maxAgeMs <= 0
      ) {
        reason = 'unsupported';
      } else {
        mode = 'remote';
        const deadline = new Promise<undefined>(resolve => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(undefined);
          }, policy.requestTimeoutMs);
        });
        const observation = await Promise.race([
          provider.evaluateCritical(subject, { key: flag.key, signal: controller.signal }),
          deadline,
          new Promise<undefined>(resolve => {
            cancel = () => {
              controller.abort();
              resolve(undefined);
            };
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) cancel();
          }),
        ]);
        const now = nowMs();
        if (signal?.aborted) {
          reason = 'cancelled';
        } else if (!observation || controller.signal.aborted || now - started > policy.requestTimeoutMs) {
          reason = 'timeout';
        } else if (observation.mode !== 'remote') {
          reason = 'unsupported';
          mode = 'unsupported';
        } else {
          mode = 'remote';
          const validTiming =
            Number.isFinite(observation.startedAtMs) &&
            Number.isFinite(observation.completedAtMs) &&
            observation.startedAtMs >= started &&
            observation.completedAtMs >= observation.startedAtMs &&
            observation.completedAtMs <= now;
          if (!validTiming) reason = 'invalid-value';
          else if (now - observation.startedAtMs > policy.maxAgeMs) reason = 'stale';
          else if (observation.failure !== undefined)
            reason = criticalFailures.includes(observation.failure) ? observation.failure : 'provider-error';
          else if (typeof observation.value !== 'boolean') reason = 'invalid-value';
          else if (observation.value) {
            reason = 'permit';
            permitStartedAt = observation.startedAtMs;
          } else reason = 'kill-switch-active';
        }
      }
    }
  } catch {
    reason = signal?.aborted ? 'cancelled' : controller.signal.aborted ? 'timeout' : 'provider-error';
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    // Also cancel transport when an adapter completes with invalid evidence.
    controller.abort();
  }
  // Aborting the provider runs its cleanup listeners before the permit can be used.
  const finished = nowMs();
  if (reason === 'permit') {
    if (signal?.aborted) reason = 'cancelled';
    else if (finished - started > policy.requestTimeoutMs) reason = 'timeout';
    else if (finished - permitStartedAt > policy.maxAgeMs) reason = 'stale';
  }
  return Object.freeze({
    outcome: reason === 'permit' ? 'allowed' : reason === 'kill-switch-active' ? 'stopped' : 'uncertain',
    reason,
    mode,
    boundary,
    durationMs: Math.max(0, finished - started),
  });
}
