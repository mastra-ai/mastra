import { booleanFlag, parseModelPayload, variantFlag } from './flag-definitions.ts';

// Use the PostHog flag key for each entry.
export const flagCatalog = {
  'advanced-document-analysis': booleanFlag(false),
  'beta-support-agent': booleanFlag(false),
  'experimental-model': variantFlag({
    variants: ['stable', 'beta'],
    defaultValue: 'stable',
    experiment: true,
    parsePayload: parseModelPayload,
  }),
  'workflow-v2': booleanFlag(false),
};
