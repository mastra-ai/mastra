import { AsyncLocalStorage } from 'node:async_hooks';
import { PostHog } from 'posthog-node';
import { createFlagRequestContext, type FlagSource } from './request-context.ts';
import { resolveFlags } from './resolver.ts';
import type { FlagEvaluation, FlagKey, FlagProvider, FlagSubject } from './resolver.ts';
import type { CriticalFlag } from './flag-definitions.ts';
import {
  checkCriticalAdmission,
  criticalPolicyFromEnvironment,
  type CriticalCheckOptions,
  type CriticalFlagProvider,
  type CriticalObservation,
} from './critical-control.ts';

const ORGANIZATION_GROUP = 'organization';
const DEFAULT_HOST = 'https://us.i.posthog.com';

interface PostHogConfig {
  projectApiKey: string;
  host?: string;
  requestTimeoutMs?: number;
  criticalRequestTimeoutMs?: number;
}

type FlagIssue = 'missing' | 'invalid-value' | 'provider-error';
type WireFlag = { value: boolean | string; payloadAbsent?: true } | { reason: FlagIssue };
type RequestStatus = {
  failure?: 'provider-error' | 'timeout';
  flags: Map<string, WireFlag>;
  signal?: AbortSignal;
  critical?: { key: string; requests: number; wire?: WireFlag };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readWireValue(value: unknown): WireFlag {
  if (typeof value === 'boolean' || typeof value === 'string') return { value };
  return { reason: value === null ? 'missing' : 'invalid-value' };
}

function readWireFlag(flag: unknown): WireFlag {
  if (!isRecord(flag)) return { reason: 'invalid-value' };
  if (flag.failed === true) return { reason: 'provider-error' };
  const { metadata } = flag;
  let wire: WireFlag;
  if (Object.hasOwn(flag, 'value')) {
    const { value, reason } = flag;
    if (
      isRecord(reason) &&
      reason.code === 'experiment_split' &&
      isRecord(metadata) &&
      typeof metadata.variant_key === 'string' &&
      metadata.variant_key !== value
    ) {
      return { reason: 'invalid-value' };
    }
    wire = readWireValue(value);
  } else {
    const { enabled, variant } = flag;
    if (typeof enabled !== 'boolean' || (variant != null && typeof variant !== 'string')) {
      return { reason: 'invalid-value' };
    }
    wire = { value: enabled ? (variant ?? true) : false };
  }
  // Literal null means an absent payload. Serialized JSON null remains an explicit payload.
  return 'value' in wire && isRecord(metadata) && metadata.payload === null ? { ...wire, payloadAbsent: true } : wire;
}

function readFlagStatus(data: unknown, status: RequestStatus): void {
  if (!isRecord(data)) {
    status.failure = 'provider-error';
    return;
  }

  const { flags, featureFlags, errorsWhileComputingFlags, quotaLimited } = data;
  if (
    errorsWhileComputingFlags === true ||
    (Array.isArray(quotaLimited) && quotaLimited.includes('feature_flags')) ||
    (!isRecord(flags) && !isRecord(featureFlags))
  ) {
    status.failure = 'provider-error';
  }

  // The SDK getter can coerce unsupported wire values to booleans. Preserve their provenance.
  if (isRecord(flags)) {
    for (const [key, flag] of Object.entries(flags)) status.flags.set(key, readWireFlag(flag));
  } else if (isRecord(featureFlags)) {
    for (const [key, value] of Object.entries(featureFlags)) status.flags.set(key, readWireValue(value));
  }
}

// Inspect critical evidence before the SDK can normalize malformed data into a boolean.
function readCriticalWire(data: unknown, key: string): WireFlag {
  if (!isRecord(data)) return { reason: 'provider-error' };
  if (data.errorsWhileComputingFlags !== false) {
    return { reason: 'provider-error' };
  }
  if (
    data.quotaLimited !== undefined &&
    (!Array.isArray(data.quotaLimited) ||
      data.quotaLimited.some(value => typeof value !== 'string') ||
      data.quotaLimited.includes('feature_flags'))
  )
    return { reason: 'provider-error' };
  if (Object.hasOwn(data, 'flags')) {
    if (!isRecord(data.flags)) return { reason: 'invalid-value' };
    if (!Object.hasOwn(data.flags, key)) return { reason: 'missing' };
    const flag = data.flags[key];
    if (!isRecord(flag)) return { reason: 'invalid-value' };
    if (flag.failed === true) return { reason: 'provider-error' };
    if (flag.failed !== undefined && flag.failed !== false) return { reason: 'invalid-value' };
    if (flag.key !== undefined && flag.key !== key) return { reason: 'invalid-value' };
    if (flag.variant != null) return { reason: 'invalid-value' };
    if (flag.enabled !== undefined && typeof flag.enabled !== 'boolean') return { reason: 'invalid-value' };
    if (flag.reason != null) {
      if (!isRecord(flag.reason)) return { reason: 'invalid-value' };
      for (const name of ['code', 'description']) {
        if (flag.reason[name] != null && typeof flag.reason[name] !== 'string') return { reason: 'invalid-value' };
      }
      if (flag.reason.condition_index != null && !Number.isInteger(flag.reason.condition_index))
        return { reason: 'invalid-value' };
    }
    if (flag.metadata != null) {
      if (!isRecord(flag.metadata)) return { reason: 'invalid-value' };
      for (const name of ['id', 'version', 'config_version', 'experiment_id']) {
        if (flag.metadata[name] != null && !Number.isInteger(flag.metadata[name])) return { reason: 'invalid-value' };
      }
      for (const name of ['description', 'payload', 'rule_type', 'rule_id', 'variant_key']) {
        if (flag.metadata[name] != null && typeof flag.metadata[name] !== 'string') return { reason: 'invalid-value' };
      }
      for (const name of ['has_experiment', 'forced_variant']) {
        if (flag.metadata[name] != null && typeof flag.metadata[name] !== 'boolean') return { reason: 'invalid-value' };
      }
    }
    const wire = readWireFlag(flag);
    if ('reason' in wire) return wire;
    if (typeof wire.value !== 'boolean') return { reason: 'invalid-value' };
    if (flag.enabled !== undefined && flag.enabled !== wire.value) return { reason: 'invalid-value' };
    if (Object.hasOwn(data, 'featureFlags') && (!isRecord(data.featureFlags) || data.featureFlags[key] !== wire.value))
      return { reason: 'invalid-value' };
    return wire;
  }
  if (!isRecord(data.featureFlags)) return { reason: 'invalid-value' };
  if (!Object.hasOwn(data.featureFlags, key)) return { reason: 'missing' };
  const value = data.featureFlags[key];
  return typeof value === 'boolean' ? { value } : { reason: 'invalid-value' };
}

function targeting(subject: FlagSubject) {
  const organizationId = subject.organizationId;
  const plan = subject.personProperties?.plan;
  const tier = subject.organizationProperties?.tier;
  return {
    groups: organizationId ? { [ORGANIZATION_GROUP]: organizationId } : undefined,
    personProperties: typeof plan === 'string' ? { plan } : undefined,
    groupProperties: organizationId && typeof tier === 'string' ? { [ORGANIZATION_GROUP]: { tier } } : undefined,
  };
}

/**
 * Adapts PostHog snapshots into ordinary decisions and uses a separate remote request for each
 * critical observation.
 */
export function createPostHogFlagProvider(
  config: PostHogConfig,
): FlagProvider & CriticalFlagProvider & { shutdown(): Promise<void> } {
  const evaluations = new AsyncLocalStorage<RequestStatus>();
  const createClient = (requestTimeoutMs: number) =>
    new PostHog(config.projectApiKey, {
      host: config.host ?? DEFAULT_HOST,
      disableGeoip: true,
      sendFeatureFlagEvent: false,
      enableLocalEvaluation: false,
      featureFlagsPollingInterval: null,
      featureFlagsRequestTimeoutMs: requestTimeoutMs,
      featureFlagsRequestMaxRetries: 0,
      // The SDK returns an empty snapshot on transport errors. Track the request outcome in the
      // execution scope so an outage is distinguishable from a valid empty response.
      async fetch(url, options) {
        const evaluation = evaluations.getStore();
        if (!evaluation || !/\/flags\/?$/.test(new URL(url).pathname)) return fetch(url, options);
        const critical = evaluation.critical;
        if (critical) critical.requests += 1;
        const signal =
          evaluation.signal && options.signal
            ? AbortSignal.any([evaluation.signal, options.signal])
            : (evaluation.signal ?? options.signal);

        const markFailure = () => {
          evaluation.failure = signal?.aborted ? 'timeout' : 'provider-error';
        };

        try {
          const response = await fetch(url, { ...options, signal });
          if (critical ? response.status !== 200 : !response.ok) markFailure();
          return {
            status: response.status,
            headers: response.headers,
            body: response.body,
            text: () => response.text(),
            async json() {
              try {
                const data = await response.json();
                if (critical) critical.wire = readCriticalWire(data, critical.key);
                readFlagStatus(data, evaluation);
                return data;
              } catch (error) {
                markFailure();
                throw error;
              }
            },
          };
        } catch (error) {
          markFailure();
          throw error;
        }
      },
    });
  const client = createClient(config.requestTimeoutMs ?? 1_000);
  const criticalClient = createClient(
    config.criticalRequestTimeoutMs ?? criticalPolicyFromEnvironment().requestTimeoutMs,
  );

  return {
    async evaluate(subject, keys, signal) {
      signal?.throwIfAborted();
      const status: RequestStatus = { flags: new Map(), signal };
      const snapshot = await evaluations.run(status, () =>
        client.evaluateFlags(subject.userId, {
          flagKeys: [...keys],
          ...targeting(subject),
        }),
      );
      signal?.throwIfAborted();

      const flags: FlagEvaluation['flags'] = Object.fromEntries(
        keys.map(key => {
          const wireFlag = status.flags.get(key);
          if (wireFlag && 'reason' in wireFlag) return [key, wireFlag];
          const value = snapshot.getFlag(key, { sendFeatureFlagEvents: false });
          if (wireFlag && value !== undefined && value !== wireFlag.value) return [key, { reason: 'invalid-value' }];
          return [key, { value, payload: wireFlag?.payloadAbsent ? undefined : snapshot.getFlagPayload(key) }];
        }),
      );
      return {
        flags,
        failure: status.failure,
        expose(key) {
          snapshot.getFlag(key, { sendFeatureFlagEvents: true });
        },
      };
    },
    async evaluateCritical(subject, { key, signal }): Promise<CriticalObservation> {
      const startedAtMs = performance.now();
      const critical: NonNullable<RequestStatus['critical']> = { key, requests: 0 };
      const status: RequestStatus = { flags: new Map(), critical, signal };
      try {
        const snapshot = await evaluations.run(status, () =>
          criticalClient.evaluateFlags(subject.userId, {
            flagKeys: [key],
            onlyEvaluateLocally: false,
            ...targeting(subject),
          }),
        );
        const wire = critical.wire;
        const value = snapshot.getFlag(key, { sendFeatureFlagEvents: false });
        const failure = signal.aborted
          ? 'timeout'
          : (status.failure ??
            (critical.requests !== 1 || !wire
              ? 'provider-error'
              : 'reason' in wire
                ? wire.reason
                : typeof wire.value !== 'boolean' || value !== wire.value
                  ? 'invalid-value'
                  : undefined));
        return {
          mode: 'remote',
          startedAtMs,
          completedAtMs: performance.now(),
          ...(failure ? { failure } : { value: value as boolean }),
        };
      } catch {
        return {
          mode: 'remote',
          startedAtMs,
          completedAtMs: performance.now(),
          failure: signal.aborted ? 'timeout' : 'provider-error',
        };
      }
    },
    async shutdown() {
      const results = await Promise.allSettled([client.shutdown(), criticalClient.shutdown()]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}

const projectApiKey = process.env.POSTHOG_PROJECT_API_KEY?.trim();
const provider = projectApiKey
  ? createPostHogFlagProvider({ projectApiKey, host: process.env.POSTHOG_HOST?.trim() || undefined })
  : undefined;

/**
 * Resolves ordinary keys for a trusted subject using the configured PostHog provider and catalog
 * defaults.
 */
export function resolvePostHogFlags(subject: FlagSubject, keys?: readonly FlagKey[], signal?: AbortSignal) {
  return resolveFlags(provider, subject, keys, undefined, signal);
}

type FlagReference = { readonly key: FlagKey };
export type BooleanFlagReference = FlagReference & { read(source: FlagSource): boolean };
type FlagContextOptions = { readonly signal: AbortSignal | undefined };

/**
 * Evaluates only the supplied definitions and returns a new Mastra request context containing their
 * snapshot.
 */
export async function loadFlagContext(
  subject: FlagSubject,
  ...flagsOrOptions: FlagReference[] | [FlagContextOptions, ...FlagReference[]]
) {
  const first = flagsOrOptions[0];
  const signal = first && 'signal' in first ? first.signal : undefined;
  const keys = flagsOrOptions.flatMap(flag => ('key' in flag ? [flag.key] : []));
  const { snapshot } = await resolvePostHogFlags(subject, keys, signal);
  return createFlagRequestContext(snapshot);
}

/** Loads a trusted context for a subject eligible for this boolean rollout. */
export async function loadEnabledFlagContext(subject: FlagSubject, flag: BooleanFlagReference, signal?: AbortSignal) {
  const context = await loadFlagContext(subject, { signal }, flag);
  return flag.read(context) ? context : undefined;
}

/**
 * Checks this flag for a trusted subject immediately before a protected action.
 * Only an allowed outcome permits the action to run.
 */
export function checkCriticalFlag(flag: CriticalFlag, subject: FlagSubject, options?: CriticalCheckOptions) {
  return checkCriticalAdmission(flag, provider, subject, options);
}

/** Returns the configured remote permit provider, or undefined when credentials are absent. */
export function getPostHogCriticalProvider() {
  return provider;
}
