import { Agent } from '@mastra/core/agent';
import { supportConfig } from './support-config.ts';

export const supportAgent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  ...supportConfig('Answer as a customer support agent. Give a concise answer with one practical next step.'),
});
