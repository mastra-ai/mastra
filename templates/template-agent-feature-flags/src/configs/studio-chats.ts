import { agentRouterId } from '../mastra/agents/agent-router.ts';
import { alphaAgent } from '../mastra/agents/alpha-agent.ts';
import { gatedStudioChat, routedStudioChat, type StudioChatPolicies } from '../mastra/server/studio-chat.ts';
import { featureFlags } from './feature-flags.ts';
import { routeSupportInStudio } from './support-routing.ts';

/** Enables local Studio chat for registered agent IDs with an explicit per-turn policy. */
export const studioChats = {
  [agentRouterId]: routedStudioChat(routeSupportInStudio),
  [alphaAgent.id]: gatedStudioChat(featureFlags.isAlphaTester, 'Alpha access is required.'),
} satisfies StudioChatPolicies;
