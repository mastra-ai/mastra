import { Agent, type AgentConfig } from '@mastra/core/agent';
import { routeStudioRequest } from '../processors/route-studio-request.ts';
import { routeAgentRequest } from '../tools/route-agent-request.ts';

export const agentRouterId = 'agent-router';

/** Creates the Studio entry agent with the routing tool and its pre-inference processor. */
export function createAgentRouterAgent(model: AgentConfig['model']) {
  return new Agent({
    id: agentRouterId,
    name: 'Agent Router',
    instructions: 'Route each request to the agent selected by the configured feature flag policy.',
    model,
    tools: { routeAgentRequest },
    inputProcessors: [routeStudioRequest],
  });
}
