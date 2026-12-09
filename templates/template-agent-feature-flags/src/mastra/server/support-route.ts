import { createRoute, HTTPException } from '@mastra/server/server-adapter';
import { z } from 'zod';
import { supportResultSchema, supportRouter } from '../../configs/support-routing.ts';
import { agentMessageSchema } from '../core/agent-router.ts';
import { requireBearerSubject } from './bearer-subject.ts';

export const supportRoute = createRoute({
  path: '/demo/support',
  method: 'POST',
  responseType: 'json',
  requiresAuth: true,
  authTransport: 'bearer',
  bodySchema: z.object({ message: agentMessageSchema }),
  responseSchema: supportResultSchema,
  handler: async ({ mastra, message, request, requestContext, abortSignal }) => {
    const user = requireBearerSubject(request, requestContext);
    const result = await supportRouter.route(mastra, message, user, undefined, abortSignal);
    if ('stop' in result) {
      throw new HTTPException(409, { res: Response.json(result, { status: 409 }) });
    }
    return result;
  },
});
