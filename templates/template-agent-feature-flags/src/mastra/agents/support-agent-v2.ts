import { Agent } from '@mastra/core/agent';
import { supportSettings } from '../../configs/support.ts';
import { supportBehavior } from './support-behavior.ts';

export const supportAgentV2 = new Agent({
  id: 'support-agent-v2',
  name: 'Support Agent V2',
  ...supportBehavior(supportSettings.instructions.beta),
});
