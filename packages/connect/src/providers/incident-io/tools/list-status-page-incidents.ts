// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listStatusPageIncidentsInputSchema = z.object({
  status_page_id: z.string().min(1),
  start_at: z.string().datetime().optional().describe('Only incidents with impact at or after this UTC time.'),
  end_at: z.string().datetime().optional().describe('Only incidents with impact at or before this UTC time.'),
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    status_page_incidents: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          incident_status: z.string(),
          published_at: z.string(),
          updates: z.array(
            z.object({ incident_status: z.string(), message: z.string(), published_at: z.string() }).passthrough(),
          ),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listStatusPageIncidentsOutputSchema = ProviderResponseSchema.extend({
  next_cursor: z.string().optional(),
});

export function listStatusPageIncidentsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_status_page_incidents',
    description:
      'List the incidents published on an incident.io status page, with the updates customers were shown. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listStatusPageIncidentsInputSchema,
    outputSchema: listStatusPageIncidentsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listStatusPageIncidentsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = { status_page_id: input.status_page_id };
      if (input.start_at !== undefined) params['start_at'] = input.start_at;
      if (input.end_at !== undefined) params['end_at'] = input.end_at;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/status_page_incidents', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
