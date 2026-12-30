import { flagValue, type FlagSource } from './request-context.ts';

/** Provider-independent validation rules used to normalize an ordinary rollout decision. */
export interface FlagDefinition {
  readonly key: string;
  readonly kind: 'boolean' | 'variant';
  readonly defaultValue: boolean | string;
  readonly isValue: (value: unknown) => value is boolean | string;
  readonly experiment?: boolean;
  readonly parsePayload?: (input: unknown) => unknown;
}

/**
 * Declares a boolean rollout. Its reader returns the default when the execution has no valid
 * assignment.
 */
export function booleanFlag<const Key extends string>(key: Key, defaultValue: boolean) {
  return {
    key,
    kind: 'boolean',
    read(source: FlagSource): boolean {
      const value = flagValue(source, key);
      return typeof value === 'boolean' ? value : defaultValue;
    },
    defaultValue,
    isValue: (value: unknown): value is boolean => typeof value === 'boolean',
  } as const;
}

/** Declares the accepted string variants, fallback and optional payload parser for a rollout. */
export function variantFlag<const Key extends string, const Variant extends string, Payload = never>(
  key: Key,
  definition: {
    variants: readonly Variant[];
    defaultValue: NoInfer<Variant>;
    experiment?: boolean;
    parsePayload?: (input: unknown) => Payload | undefined;
  },
) {
  const { variants, defaultValue, experiment = false, parsePayload } = definition;
  return {
    key,
    kind: 'variant',
    read(source: FlagSource): Variant {
      const value = flagValue(source, key);
      return variants.find(variant => variant === value) ?? defaultValue;
    },
    variants,
    defaultValue,
    experiment,
    parsePayload,
    isValue: (value: unknown): value is Variant => variants.some(variant => variant === value),
  } as const;
}

/** Declares a remote permit checked at execution boundaries outside the ordinary rollout snapshot. */
export function criticalFlag<const Key extends string>(key: Key) {
  return { key, kind: 'critical' } as const;
}

export type CriticalFlag = ReturnType<typeof criticalFlag>;

export type FlagValue<Definition> = Definition extends { isValue: (value: unknown) => value is infer Value }
  ? Value
  : never;

export type FlagPayload<Definition> = Definition extends { parsePayload: infer Parser }
  ? Exclude<ReturnType<Extract<Parser, (input: unknown) => unknown>>, undefined>
  : never;

/**
 * Accepts a model step budget from 1 to 10. Invalid payloads cause the resolver to use the flag
 * default.
 */
export function parseModelPayload(input: unknown): Readonly<{ maxSteps: number }> | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'maxSteps')) return undefined;

  const { maxSteps } = input as Record<string, unknown>;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 10) return undefined;
  return Object.freeze({ maxSteps });
}
