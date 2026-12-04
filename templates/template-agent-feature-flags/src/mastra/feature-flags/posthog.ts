import { AsyncLocalStorage } from 'node:async_hooks';
import { PostHog } from 'posthog-node';
import { resolveFlags } from './resolver.ts';
import type { FlagEvaluation, FlagKey, FlagProvider, FlagSubject } from './resolver.ts';

const ORGANIZATION_GROUP = 'organization';
const DEFAULT_HOST = 'https://us.i.posthog.com';

interface PostHogConfig {
  projectApiKey: string;
  host?: string;
  requestTimeoutMs?: number;
}

type FlagIssue = 'missing' | 'invalid-value' | 'provider-error';
type WireFlag = { value: boolean | string } | { reason: FlagIssue };
type RequestStatus = { failure?: 'provider-error' | 'timeout'; flags: Map<string, WireFlag> };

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
  if (Object.hasOwn(flag, 'value')) {
    const { value, reason, metadata } = flag;
    if (
      isRecord(reason) &&
      reason.code === 'experiment_split' &&
      isRecord(metadata) &&
      typeof metadata.variant_key === 'string' &&
      metadata.variant_key !== value
    ) {
      return { reason: 'invalid-value' };
    }
    return readWireValue(value);
  }

  const { enabled, variant } = flag;
  if (typeof enabled !== 'boolean' || (variant != null && typeof variant !== 'string')) {
    return { reason: 'invalid-value' };
  }
  return { value: enabled ? (variant ?? true) : false };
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

export function createPostHogFlagProvider(config: PostHogConfig): FlagProvider & { shutdown(): Promise<void> } {
  const evaluations = new AsyncLocalStorage<RequestStatus>();
  const client = new PostHog(config.projectApiKey, {
    host: config.host ?? DEFAULT_HOST,
    disableGeoip: true,
    sendFeatureFlagEvent: false,
    featureFlagsRequestTimeoutMs: config.requestTimeoutMs ?? 1_000,
    featureFlagsRequestMaxRetries: 0,
    // The SDK returns an empty snapshot on transport errors. Track the request outcome in the
    // execution scope so an outage is distinguishable from a valid empty response.
    async fetch(url, options) {
      const evaluation = evaluations.getStore();
      if (!evaluation || !/\/flags\/?$/.test(new URL(url).pathname)) return fetch(url, options);

      const markFailure = () => {
        evaluation.failure = options.signal?.aborted ? 'timeout' : 'provider-error';
      };

      try {
        const response = await fetch(url, options);
        if (!response.ok) markFailure();
        return {
          status: response.status,
          headers: response.headers,
          body: response.body,
          text: () => response.text(),
          async json() {
            try {
              const data = await response.json();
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

  return {
    async evaluate(subject, keys) {
      const status: RequestStatus = { flags: new Map() };
      const organizationId = subject.organizationId;
      const plan = subject.personProperties?.plan;
      const tier = subject.organizationProperties?.tier;
      const snapshot = await evaluations.run(status, () =>
        client.evaluateFlags(subject.userId, {
          flagKeys: [...keys],
          groups: organizationId ? { [ORGANIZATION_GROUP]: organizationId } : undefined,
          personProperties: typeof plan === 'string' ? { plan } : undefined,
          groupProperties: organizationId && typeof tier === 'string' ? { [ORGANIZATION_GROUP]: { tier } } : undefined,
        }),
      );

      const flags: FlagEvaluation['flags'] = Object.fromEntries(
        keys.map(key => {
          const wireFlag = status.flags.get(key);
          if (wireFlag && 'reason' in wireFlag) return [key, wireFlag];
          const value = snapshot.getFlag(key, { sendFeatureFlagEvents: false });
          if (wireFlag && value !== undefined && value !== wireFlag.value) return [key, { reason: 'invalid-value' }];
          return [key, { value, payload: snapshot.getFlagPayload(key) }];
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
    shutdown: () => client.shutdown(),
  };
}

const projectApiKey = process.env.POSTHOG_PROJECT_API_KEY?.trim();
const provider = projectApiKey
  ? createPostHogFlagProvider({ projectApiKey, host: process.env.POSTHOG_HOST?.trim() || undefined })
  : undefined;

export function resolvePostHogFlags(subject: FlagSubject, keys?: readonly FlagKey[]) {
  return resolveFlags(provider, subject, keys);
}
