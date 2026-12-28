// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { escalationSchema } from '../escalation.js';

export const getEscalationInputSchema = z.object({ id: z.string().min(1).describe('The ID of the escalation.') });

export const getEscalationOutputSchema = z.object({ escalation: escalationSchema }).passthrough();

export function getEscalationTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_get_escalation',
    description: 'Get an escalation (page) in incident.io, with who was notified and who acknowledged.',
    inputSchema: getEscalationInputSchema,
    outputSchema: getEscalationOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getEscalationOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        endpoint: `/v3/escalations/${encodeURIComponent(input.id)}`,
        retries: 3,
      });
      return getEscalationOutputSchema.parse(response.data);
    },
  });
}
