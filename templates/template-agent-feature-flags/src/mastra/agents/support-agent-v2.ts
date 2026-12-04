import { Agent } from '@mastra/core/agent';
import { supportConfig } from './support-config.ts';

export const supportAgentV2 = new Agent({
  id: 'support-agent-v2',
  name: 'Support Agent V2',
  ...supportConfig('Triage the support issue. Summarize the impact and give prioritized troubleshooting steps.'),
});
