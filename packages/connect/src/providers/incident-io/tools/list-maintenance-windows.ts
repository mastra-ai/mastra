// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listMaintenanceWindowsInputSchema = z.object({
  status: z.enum(['active', 'upcoming', 'past']).optional(),
  page_size: z.number().int().min(1).max(50).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    maintenance_windows: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          start_at: z.string(),
          end_at: z.string(),
          incident_id: z.string().nullish(),
          alert_condition_groups: z.array(z.object({}).passthrough()),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listMaintenanceWindowsOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listMaintenanceWindowsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_maintenance_windows',
    description:
      'List maintenance windows in incident.io. Use it to check whether an alert falls inside planned work. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listMaintenanceWindowsInputSchema,
    outputSchema: listMaintenanceWindowsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listMaintenanceWindowsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.status !== undefined) params['status'] = input.status;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v1/maintenance_windows', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
