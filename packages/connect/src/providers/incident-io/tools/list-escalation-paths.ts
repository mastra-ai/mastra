// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { escalationPathSchema } from '../escalation.js';

export const listEscalationPathsInputSchema = z.object({
  page_size: z.number().int().min(1).max(25).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    escalation_paths: z.array(escalationPathSchema),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listEscalationPathsOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listEscalationPathsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_escalation_paths',
    description:
      'List escalation paths in incident.io, with who each one would page now. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listEscalationPathsInputSchema,
    outputSchema: listEscalationPathsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listEscalationPathsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v3/escalation_paths', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
