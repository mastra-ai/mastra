import { featureFlags } from './feature-flags.ts';

export const supportFlagKeys = [
  featureFlags.advancedDocumentAnalysis.key,
  featureFlags.betaSupportAgent.key,
  featureFlags.experimentalModel.key,
  featureFlags.workflowV2.key,
] as const;

export const supportAgentIds = {
  stable: 'support-agent',
  beta: 'support-agent-v2',
} as const;

export const supportSettings = {
  models: {
    stable: 'openai/gpt-5-nano',
    beta: 'openai/gpt-5-mini',
  },
  instructions: {
    stable: 'Answer as a customer support agent. Give a concise answer with one practical next step.',
    beta: 'Triage the support issue. Summarize the impact and give prioritized troubleshooting steps.',
  },
  documentInstructions: {
    enabled: 'When asked to analyze a supplied document, use the analyzeDocument tool.',
    disabled: 'Use the details provided in the request and ask for any missing information.',
  },
  defaultMaxSteps: 3,
} as const;
