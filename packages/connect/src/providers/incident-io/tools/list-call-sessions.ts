// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listCallSessionsInputSchema = z.object({
  incident_id: z.string().min(1).describe('The ID of the incident.'),
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    call_sessions: z.array(
      z
        .object({ id: z.string(), incident_id: z.string(), started_at: z.string(), ended_at: z.string().nullish() })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listCallSessionsOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listCallSessionsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_call_sessions',
    description:
      'List the recorded calls for an incident in incident.io, newest first. Read what was said with incident_io_list_call_transcript_entries. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listCallSessionsInputSchema,
    outputSchema: listCallSessionsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listCallSessionsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      params['incident_id'] = input.incident_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/call_sessions', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
