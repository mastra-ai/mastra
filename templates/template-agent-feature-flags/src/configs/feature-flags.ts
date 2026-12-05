import { booleanFlag, parseModelPayload, variantFlag } from '../mastra/core/feature-flags/flag-definitions.ts';

export const supportFlags = {
  advancedDocumentAnalysis: 'advanced-document-analysis',
  betaSupportAgent: 'beta-support-agent',
  experimentalModel: 'experimental-model',
  workflowV2: 'workflow-v2',
} as const;

// A separate remote allow flag; it never becomes an experiment or an ordinary snapshot key.
export const criticalFlags = { betaRuntimeEnabled: 'beta-runtime-enabled' } as const;

// Use the PostHog flag key for each entry.
export const flagCatalog = {
  [supportFlags.advancedDocumentAnalysis]: booleanFlag(false),
  [supportFlags.betaSupportAgent]: booleanFlag(false),
  [supportFlags.experimentalModel]: variantFlag({
    variants: ['stable', 'beta'],
    defaultValue: 'stable',
    experiment: true,
    parsePayload: parseModelPayload,
  }),
  [supportFlags.workflowV2]: booleanFlag(false),
};
