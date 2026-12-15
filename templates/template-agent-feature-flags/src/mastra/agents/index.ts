import { supportSettings } from '../../configs/support-settings.ts';
import { createAgentRouterAgent } from './agent-router.ts';
import { alphaAgent } from './alpha-agent.ts';
import { supportAgent } from './support-agent.ts';
import { supportAgentV2 } from './support-agent-v2.ts';

export const agents = {
  alphaAgent,
  supportAgent,
  supportAgentV2,
  agentRouter: createAgentRouterAgent(supportSettings.models.stable),
};
