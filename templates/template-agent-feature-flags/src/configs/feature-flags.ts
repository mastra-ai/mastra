import {
  booleanFlag,
  criticalFlag,
  parseModelPayload,
  variantFlag,
} from '../mastra/core/feature-flags/flag-definitions.ts';

export const featureFlags = {
  isAlphaTester: booleanFlag('is-alpha-tester', false),
  advancedDocumentAnalysis: booleanFlag('advanced-document-analysis', false),
  betaSupportAgent: booleanFlag('beta-support-agent', false),
  experimentalModel: variantFlag('experimental-model', {
    variants: ['stable', 'beta'],
    defaultValue: 'stable',
    experiment: true,
    parsePayload: parseModelPayload,
  }),
  workflowV2: booleanFlag('workflow-v2', false),
  betaRuntimeEnabled: criticalFlag('beta-runtime-enabled'),
} as const;
