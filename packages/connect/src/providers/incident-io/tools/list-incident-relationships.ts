// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listIncidentRelationshipsInputSchema = z.object({
  incident_id: z.string().min(1).describe('The ID of the incident.'),
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    incident_relationships: z.array(
      z
        .object({
          id: z.string(),
          incident: z.object({ id: z.string(), external_id: z.number(), name: z.string() }).passthrough(),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listIncidentRelationshipsOutputSchema = ProviderResponseSchema.extend({
  next_cursor: z.string().optional(),
});

export function listIncidentRelationshipsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_incident_relationships',
    description:
      'List the incidents related to an incident in incident.io. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listIncidentRelationshipsInputSchema,
    outputSchema: listIncidentRelationshipsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listIncidentRelationshipsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      params['incident_id'] = input.incident_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v1/incident_relationships', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
