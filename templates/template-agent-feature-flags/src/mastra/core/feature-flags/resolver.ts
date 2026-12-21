import { featureFlags } from '../../../configs/feature-flags.ts';
import type { FlagDefinition, FlagPayload, FlagValue } from './flag-definitions.ts';

type RegisteredFlag = (typeof featureFlags)[keyof typeof featureFlags];
type RolloutFlag = Exclude<RegisteredFlag, { kind: 'critical' }>;
type Catalog = { [Definition in RolloutFlag as Definition['key']]: Definition };
export type FlagKey = keyof Catalog;

const registeredFlags = Object.entries(featureFlags);
const registeredKeys = registeredFlags.map(([, flag]) => flag.key);
if (new Set(registeredKeys).size !== registeredKeys.length)
  throw new Error('PostHog feature flag keys must be unique.');

const rolloutFlagEntries = Object.freeze(
  registeredFlags.filter((entry): entry is [string, RolloutFlag] => entry[1].kind !== 'critical'),
);
const rolloutFlagKeys: readonly FlagKey[] = Object.freeze(rolloutFlagEntries.map(([, flag]) => flag.key));

/** Maps PostHog keys to typed ordinary rollout definitions for validation and fallback. */
export const flagCatalog = Object.freeze(
  Object.fromEntries(rolloutFlagEntries.map(([, flag]) => [flag.key, flag])),
) as Catalog;

/** Server-supplied user and optional organization attributes used for flag targeting. */
export interface FlagSubject {
  readonly userId: string;
  readonly organizationId?: string;
  readonly personProperties?: Readonly<{ plan?: string }>;
  readonly organizationProperties?: Readonly<{ tier?: string }>;
}

type ProviderFailure = 'timeout' | 'provider-error' | 'provider-unavailable';
export const fallbackReasons = [
  'timeout',
  'provider-error',
  'provider-unavailable',
  'missing',
  'inactive',
  'invalid-value',
  'invalid-payload',
] as const;
type FallbackReason = (typeof fallbackReasons)[number];
type RawFlag = Readonly<
  { value: unknown; payload?: unknown } | { reason: 'missing' | 'invalid-value' | 'provider-error' }
>;

export interface FlagEvaluation {
  readonly flags: Readonly<Partial<Record<FlagKey, RawFlag>>>;
  readonly failure?: ProviderFailure;
  readonly expose?: (key: FlagKey) => void;
}

/** Evaluates the requested keys together for one subject and optionally records experiment exposure. */
export interface FlagProvider {
  evaluate(subject: FlagSubject, keys: readonly FlagKey[], signal?: AbortSignal): Promise<FlagEvaluation>;
}

/** An accepted provider value or a catalog default with its fallback reason. */
export type FlagDecision<Key extends FlagKey> = Readonly<
  | { value: FlagValue<Catalog[Key]>; source: 'provider'; payload?: FlagPayload<Catalog[Key]> }
  | { value: FlagValue<Catalog[Key]>; source: 'default'; reason: FallbackReason }
>;

/** Serializable rollout decisions and their evaluation timestamp, retained across workflow suspension. */
export interface FlagSnapshot {
  readonly evaluatedAt: string;
  readonly decisions: Readonly<{ [Key in FlagKey]?: FlagDecision<Key> }>;
}

/** Pairs a serializable snapshot with a process-local hook for recording exposure on consumption. */
export interface FlagExecution {
  readonly snapshot: FlagSnapshot;
  consume<Key extends FlagKey>(key: Key): FlagDecision<Key> | undefined;
}

function normalizeFlag(key: FlagKey, result: FlagEvaluation) {
  const definition: FlagDefinition = flagCatalog[key];
  const raw = result.flags[key];
  const fallback = (reason: FallbackReason) =>
    Object.freeze({ value: definition.defaultValue, source: 'default' as const, reason });

  if (raw && 'reason' in raw) return fallback(raw.reason);
  if (raw?.value === undefined) return fallback(result.failure ?? 'missing');
  if (definition.kind === 'variant' && raw.value === false) return fallback('inactive');
  if (!definition.isValue(raw.value)) return fallback('invalid-value');

  if (definition.parsePayload && raw.payload !== undefined) {
    const payload = definition.parsePayload(raw.payload);
    if (payload === undefined) return fallback('invalid-payload');
    return Object.freeze({ value: raw.value, source: 'provider', payload });
  }

  return Object.freeze({ value: raw.value, source: 'provider' });
}

async function evaluateWithinDeadline(
  provider: FlagProvider,
  subject: FlagSubject,
  keys: readonly FlagKey[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FlagEvaluation> {
  const expiresAt = performance.now() + timeoutMs;
  const timeout: FlagEvaluation = { flags: {}, failure: 'timeout' };
  const providerFailed = (): FlagEvaluation =>
    performance.now() > expiresAt ? timeout : { flags: {}, failure: 'provider-error' };
  const controller = new AbortController();
  const evaluationSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let onCancel: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    signal?.throwIfAborted();
    const cancelled = new Promise<undefined>(resolve => {
      onCancel = () => resolve(undefined);
      signal?.addEventListener('abort', onCancel, { once: true });
    });
    const deadline = new Promise<FlagEvaluation>(resolve => {
      timer = setTimeout(() => {
        resolve(timeout);
        controller.abort();
      }, timeoutMs);
    });
    const evaluation = Promise.resolve()
      .then(() => {
        evaluationSignal.throwIfAborted();
        return provider.evaluate(subject, keys, evaluationSignal);
      })
      .then(result => (performance.now() > expiresAt ? timeout : result), providerFailed);
    const result = await Promise.race([deadline, evaluation, cancelled]);
    signal?.throwIfAborted();
    return result ?? timeout;
  } finally {
    if (onCancel) signal?.removeEventListener('abort', onCancel);
    clearTimeout(timer);
  }
}

/**
 * Evaluates distinct keys in one bounded provider call and applies defaults per key. Calling consume
 * records an accepted experiment at most once per execution.
 */
export async function resolveFlags(
  provider: FlagProvider | undefined,
  subject: FlagSubject,
  keys: readonly FlagKey[] = rolloutFlagKeys,
  timeoutMs = 1_500,
  signal?: AbortSignal,
): Promise<FlagExecution> {
  signal?.throwIfAborted();
  const requestedKeys = [...new Set(keys)];
  let result: FlagEvaluation = { flags: {}, failure: 'provider-unavailable' };
  if (provider && requestedKeys.length > 0) {
    result = await evaluateWithinDeadline(provider, subject, requestedKeys, timeoutMs, signal);
  }
  signal?.throwIfAborted();
  const snapshot: FlagSnapshot = Object.freeze({
    evaluatedAt: new Date().toISOString(),
    decisions: Object.freeze(Object.fromEntries(requestedKeys.map(key => [key, normalizeFlag(key, result)]))),
  });
  const exposed = new Set<FlagKey>();

  return {
    snapshot,
    consume(key) {
      const decision = snapshot.decisions[key];
      const definition: FlagDefinition = flagCatalog[key];
      if (decision?.source === 'provider' && definition.experiment && !exposed.has(key)) {
        exposed.add(key);
        try {
          result.expose?.(key);
        } catch {
          // Exposure is best-effort and must not change the selected behavior.
        }
      }
      return decision;
    },
  };
}
