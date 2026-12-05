import { Agent } from '@mastra/core/agent';
import { supportSettings } from '../../configs/support.ts';
import { supportBehavior } from './support-behavior.ts';

export const supportAgent = new Agent({
  id: 'support-agent',
  name: 'Support Agent',
  ...supportBehavior(supportSettings.instructions.stable),
});
