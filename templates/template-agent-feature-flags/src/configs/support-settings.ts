/** Registered Mastra IDs selected by the support routing policy. */
export const supportAgentIds = {
  stable: 'support-agent',
  beta: 'support-agent-v2',
} as const;

/** Registered workflow IDs selected by the support rollout. */
export const supportWorkflowIds = { stable: 'support-workflow-stable', beta: 'support-workflow-beta' } as const;

/** Models, prompt text and default generation budget used by the two support agents. */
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
