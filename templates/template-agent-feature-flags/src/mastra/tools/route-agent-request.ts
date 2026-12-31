import type { TracingContext } from '@mastra/core/observability';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { agentRouteResultSchema, type AgentRouteHandler } from '../core/agent-router.ts';

type PendingRoute = (tracingContext?: TracingContext, abortSignal?: AbortSignal) => ReturnType<AgentRouteHandler>;

const contextKey = 'studioAgentRoute';
const pendingRoutes = new WeakMap<object, PendingRoute>();

/** Binds a single-use server callback to the Studio request context. */
export function bindAgentRouterRequest(requestContext: RequestContext, route: PendingRoute) {
  const reference = {};
  pendingRoutes.set(reference, route);
  requestContext.set(contextKey, reference);
}

/** Consumes the callback bound to this Studio request and returns the selected agent's result. */
export const routeAgentRequest = createTool({
  id: 'route-agent-request',
  description: 'Route the current Studio request using the configured feature flag policy.',
  inputSchema: z.strictObject({}),
  outputSchema: agentRouteResultSchema,
  execute: async (_input, { requestContext, tracingContext, abortSignal }) => {
    const reference = requestContext.getRaw(contextKey);
    if (typeof reference !== 'object' || reference === null) throw new Error('A pending Studio route is required.');
    const route = pendingRoutes.get(reference);
    if (!route) throw new Error('A pending Studio route is required.');
    // Consume the server-created reference before starting any provider work.
    pendingRoutes.delete(reference);
    return route(tracingContext, abortSignal);
  },
});
