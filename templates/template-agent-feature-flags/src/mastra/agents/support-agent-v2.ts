import { Agent } from '@mastra/core/agent';
import { supportAgentIds, supportSettings } from '../../configs/support.ts';
import { supportBehavior } from './support-behavior.ts';

export const supportAgentV2 = new Agent({
  id: supportAgentIds.beta,
  name: 'Support Agent V2',
  ...supportBehavior(supportSettings.instructions.beta),
});
