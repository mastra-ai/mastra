import { Agent } from '@mastra/core/agent';
import { supportAgentIds, supportSettings } from '../../configs/support.ts';
import { supportBehavior } from './support-behavior.ts';

export const supportAgent = new Agent({
  id: supportAgentIds.stable,
  name: 'Support Agent',
  ...supportBehavior(supportSettings.instructions.stable),
});
