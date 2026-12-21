import {
  booleanFlag,
  criticalFlag,
  type FlagDefinition,
  parseModelPayload,
  variantFlag,
} from '../mastra/core/feature-flags/flag-definitions.ts';

/**
 * Includes this definition in support checkpoints and telemetry.
 * A non-default assignment requires a fresh beta permit at entry.
 */
function supportRollout<T extends FlagDefinition>(flag: T) {
  return { ...flag, scope: 'support' } as const;
}

/** Defines the PostHog keys, defaults and targeting scope used by the template. */
export const featureFlags = {
  isAlphaTester: booleanFlag('is-alpha-tester', false),
  advancedDocumentAnalysis: supportRollout(booleanFlag('advanced-document-analysis', false)),
  betaSupportAgent: supportRollout(booleanFlag('beta-support-agent', false)),
  experimentalModel: supportRollout(
    variantFlag('experimental-model', {
      variants: ['stable', 'beta'],
      defaultValue: 'stable',
      experiment: true,
      parsePayload: parseModelPayload,
    }),
  ),
  workflowV2: supportRollout(booleanFlag('workflow-v2', false)),
  betaRuntimeEnabled: criticalFlag('beta-runtime-enabled'),
} as const;

type RegisteredFlag = (typeof featureFlags)[keyof typeof featureFlags];
export type SupportRollout = Extract<RegisteredFlag, { scope: 'support' }>;

/** Selects the definitions shared by support admission, telemetry and saved checkpoints. */
export function isSupportRollout(flag: RegisteredFlag): flag is SupportRollout {
  return 'scope' in flag && flag.scope === 'support';
}
