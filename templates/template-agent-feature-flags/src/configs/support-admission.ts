import { featureFlags, isSupportRollout } from './feature-flags.ts';
import type { CriticalAdmission } from '../mastra/core/feature-flags/critical-control.ts';
import { checkCriticalFlag } from '../mastra/core/feature-flags/posthog.ts';
import {
  flagCatalog,
  type FlagExecution,
  type FlagKey,
  type FlagSnapshot,
  type FlagSubject,
} from '../mastra/core/feature-flags/resolver.ts';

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
  subject: FlagSubject,
  signal?: AbortSignal,
): Promise<SupportFlagExecution> {
  const observedSnapshot = execution.snapshot;
  const betaKeys = Object.values(featureFlags)
    .filter(isSupportRollout)
    .filter(flag => flag.read(observedSnapshot) !== flag.defaultValue)
    .map(flag => flag.key);
  const critical: CriticalAdmission = betaKeys.length
    ? await checkCriticalFlag(featureFlags.betaRuntimeEnabled, subject, { boundary: 'entry', signal })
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
