// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { escalationPathSchema } from '../escalation.js';

export const getEscalationPathInputSchema = z.object({
  id: z.string().min(1).describe('The ID of the escalation path.'),
});

export const getEscalationPathOutputSchema = z.object({ escalation_path: escalationPathSchema }).passthrough();

export function getEscalationPathTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_get_escalation_path',
    description: 'Get an escalation path in incident.io, with its steps and who it would page now.',
    inputSchema: getEscalationPathInputSchema,
    outputSchema: getEscalationPathOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getEscalationPathOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        endpoint: `/v3/escalation_paths/${encodeURIComponent(input.id)}`,
        retries: 3,
      });
      return getEscalationPathOutputSchema.parse(response.data);
    },
  });
}
