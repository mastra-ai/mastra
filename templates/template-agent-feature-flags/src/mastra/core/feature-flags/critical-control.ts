import { z } from 'zod';
import { featureFlags, isSupportRollout } from '../../../configs/feature-flags.ts';
import { flagCatalog, type FlagExecution, type FlagKey, type FlagSnapshot, type FlagSubject } from './resolver.ts';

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
  evaluateCritical(subject: FlagSubject, options: { signal: AbortSignal }): Promise<CriticalObservation>;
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
    requestTimeoutMs: positiveMilliseconds(env.BETA_CRITICAL_REQUEST_TIMEOUT_MS, 1_000),
    maxAgeMs: positiveMilliseconds(env.BETA_CRITICAL_MAX_AGE_MS, 1_500),
  });
}

/**
 * Requires a fresh remote true within the configured deadline. A denial or uncertain observation
 * blocks beta admission.
 */
export async function checkCriticalAdmission(
  provider: CriticalFlagProvider | undefined,
  subject: FlagSubject,
  policy: CriticalPolicy = criticalPolicyFromEnvironment(),
  nowMs: () => number = () => performance.now(),
  signal?: AbortSignal,
): Promise<CriticalAdmission> {
  const started = nowMs();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason: CriticalReason = 'provider-unavailable';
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
          provider.evaluateCritical(subject, { signal: controller.signal }),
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
          else reason = observation.value ? 'permit' : 'kill-switch-active';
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
  return Object.freeze({
    outcome: reason === 'permit' ? 'allowed' : reason === 'kill-switch-active' ? 'stopped' : 'uncertain',
    reason,
    mode,
    boundary: 'entry',
    durationMs: Math.max(0, nowMs() - started),
  });
}

const admissions = new WeakMap<FlagSnapshot, CriticalAdmission>();
/** Looks up the process-local entry decision associated with an effective snapshot. */
export function criticalAdmissionFor(snapshot: FlagSnapshot): CriticalAdmission | undefined {
  return admissions.get(snapshot);
}

export interface SupportFlagExecution extends FlagExecution {
  readonly observedSnapshot: FlagSnapshot;
  readonly critical: CriticalAdmission;
}

/**
 * Checks the live permit when the rollout selects a protected capability. Suppressed decisions use
 * their defaults and skip experiment exposure.
 */
export async function admitSupportExecution(
  execution: FlagExecution,
  provider: CriticalFlagProvider | undefined,
  subject: FlagSubject,
  policy?: CriticalPolicy,
  signal?: AbortSignal,
): Promise<SupportFlagExecution> {
  const observedSnapshot = execution.snapshot;
  const betaKeys = Object.values(featureFlags)
    .filter(isSupportRollout)
    .filter(flag => flag.read(observedSnapshot) !== flag.defaultValue)
    .map(flag => flag.key);
  const critical: CriticalAdmission = betaKeys.length
    ? await checkCriticalAdmission(provider, subject, policy, undefined, signal)
    : Object.freeze({ outcome: 'skipped', reason: 'not-required', mode: 'skipped', boundary: 'entry', durationMs: 0 });
  const suppressed = new Set<FlagKey>(critical.outcome === 'allowed' ? [] : betaKeys);
  const decisions = { ...observedSnapshot.decisions };
  for (const key of suppressed) {
    // Retain the version-1 snapshot shape and its accepted default provenance vocabulary.
    const reason =
      critical.reason === 'kill-switch-active'
        ? 'inactive'
        : critical.reason === 'timeout'
          ? 'timeout'
          : critical.reason === 'missing'
            ? 'missing'
            : critical.reason === 'invalid-value'
              ? 'invalid-value'
              : critical.reason === 'provider-unavailable' || critical.reason === 'unsupported'
                ? 'provider-unavailable'
                : 'provider-error';
    Object.assign(decisions, {
      [key]: Object.freeze({ value: flagCatalog[key].defaultValue, source: 'default', reason }),
    });
  }
  const snapshot = suppressed.size
    ? Object.freeze({ evaluatedAt: observedSnapshot.evaluatedAt, decisions: Object.freeze(decisions) })
    : observedSnapshot;
  admissions.set(snapshot, critical);
  return {
    snapshot,
    observedSnapshot,
    critical,
    consume(key) {
      return suppressed.has(key) ? snapshot.decisions[key] : execution.consume(key);
    },
  };
}
