// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listIncidentActivityLogEntriesInputSchema = z.object({
  incident_id: z.string().min(1).describe('The ID of the incident.'),
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    incident_activity_log_entries: z.array(
      z
        .object({
          id: z.string(),
          incident_id: z.string(),
          type: z.string(),
          title: z.string(),
          content: z.object({}).passthrough().nullish(),
          occurred_at: z.string(),
          created_at: z.string(),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listIncidentActivityLogEntriesOutputSchema = ProviderResponseSchema.extend({
  next_cursor: z.string().optional(),
});

export function listIncidentActivityLogEntriesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_incident_activity_log_entries',
    description:
      'List what has happened on an incident in incident.io, oldest first: status, severity, role and summary changes, updates, escalations, alerts and follow-ups. Chat messages and call transcripts are not included. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listIncidentActivityLogEntriesInputSchema,
    outputSchema: listIncidentActivityLogEntriesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listIncidentActivityLogEntriesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      params['incident_id'] = input.incident_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/incident_activity_log_entries', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
