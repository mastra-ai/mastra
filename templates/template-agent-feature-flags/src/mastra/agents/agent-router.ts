import { Agent, type AgentConfig } from '@mastra/core/agent';
import type { InputProcessor } from '@mastra/core/processors';
import { agentRouteResultSchema } from '../core/agent-router.ts';
import { routeAgentRequest } from '../tools/route-agent-request.ts';

export const agentRouterId = 'agent-router';

const routeStudioRequest: InputProcessor = {
  id: 'route-studio-request',
  async processLLMRequest({ requestContext, tracingContext, abortSignal, abort }) {
    const toolResult = await routeAgentRequest
      .execute?.({}, { requestContext, tracingContext, abortSignal })
      .catch(() => undefined);
    const verified = agentRouteResultSchema.safeParse(toolResult);
    if (!verified.success) return abort('Agent routing failed. Try again or use the example workflow.');

    const result = verified.data;
    const { agentId, variant } = result;
    const variantLabel = variant === undefined ? '' : ` · Variant: \`${variant}\``;
    const text =
      'stop' in result
        ? `Stopped: \`${result.stop.code}\` · Reason: \`${result.stop.reason}\`\n\nAgent: \`${agentId}\`${variantLabel}`
        : result.answer + `\n\nAgent: \`${agentId}\`${variantLabel}`;
    // Serve the verified tool result on the native stream without another inference call.
    return {
      response: {
        chunks: [
          { type: 'stream-start', payload: { warnings: [] } },
          { type: 'text-start', payload: { id: 'routed-answer' } },
          { type: 'text-delta', payload: { id: 'routed-answer', text } },
          { type: 'text-end', payload: { id: 'routed-answer' } },
          {
            type: 'finish',
            payload: {
              stepResult: { reason: 'stop' },
              output: { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
              metadata: {},
              messages: { all: [], user: [], nonUser: [] },
            },
          },
        ],
      },
    };
  },
};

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
