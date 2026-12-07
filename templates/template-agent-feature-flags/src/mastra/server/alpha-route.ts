import { createRoute, HTTPException } from '@mastra/server/server-adapter';
import { z } from 'zod';
import { featureFlags } from '../../configs/feature-flags.ts';
import { alphaAgent } from '../agents/alpha-agent.ts';
import { agentMessageSchema } from '../core/agent-router.ts';
import { loadFlagContext } from '../core/feature-flags/posthog.ts';
import type { FlagSubject } from '../core/feature-flags/resolver.ts';
import { requireBearerSubject } from './bearer-subject.ts';

const { isAlphaTester } = featureFlags;

export async function loadAlphaRequestContext(subject: FlagSubject, signal?: AbortSignal) {
  const flags = await loadFlagContext(subject, { signal }, isAlphaTester);
  return isAlphaTester.read(flags) ? flags : undefined;
}

const route = createRoute({
  path: '/demo/alpha',
  method: 'POST',
  requiresAuth: true,
  authTransport: 'bearer',
  responseType: 'json',
  bodySchema: z.strictObject({ message: agentMessageSchema }),
  responseSchema: z.object({ agentId: z.string(), answer: z.string() }),
  handler: async ({ mastra, message, request, requestContext, abortSignal }) => {
    const user = requireBearerSubject(request, requestContext);
    const flags = await loadAlphaRequestContext(user, abortSignal);
    if (!flags) throw new HTTPException(403, { message: 'Alpha access is required.' });

    const agent = mastra.getAgentById(alphaAgent.id);
    const result = await agent.generate(message, { requestContext: flags, abortSignal });
    return { agentId: agent.id, answer: result.text };
  },
});

export const alphaRoute = { ...route, requiredAgent: alphaAgent.id };
