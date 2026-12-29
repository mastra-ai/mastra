// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { escalationSchema } from '../escalation.js';

export const listEscalationsInputSchema = z.object({
  alert_id: z.string().min(1).optional(),
  incident_id: z.string().min(1).optional(),
  status: z
    .array(
      z.enum([
        'pending',
        'triggered',
        'acked',
        'resolved',
        'expired',
        'cancelled',
        'snoozed',
        'delayed',
        'pending_repeat',
      ]),
    )
    .min(1)
    .optional(),
  page_size: z.number().int().min(1).max(50).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    escalations: z.array(escalationSchema),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listEscalationsOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listEscalationsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_escalations',
    description:
      'List escalations (pages) in incident.io, with who was notified and who acknowledged. Filter by alert, incident or status. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listEscalationsInputSchema,
    outputSchema: listEscalationsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listEscalationsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string | string[]> = {};
      if (input.alert_id !== undefined) params['alert[one_of]'] = input.alert_id;
      if (input.incident_id !== undefined) params['incident[one_of]'] = input.incident_id;
      if (input.status !== undefined) params['status[one_of]'] = input.status;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v3/escalations', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
