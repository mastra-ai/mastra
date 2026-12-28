// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertNoteSchema } from '../alert-note.js';
import { alertTarget, alertTargetMessage, hasOneAlertTarget } from '../alert-target.js';

export const listAlertNotesInputSchema = z
  .object({ ...alertTarget, page_size: z.number().int().min(1).max(250).optional(), after: z.string().optional() })
  .refine(hasOneAlertTarget, alertTargetMessage);

const ProviderResponseSchema = z
  .object({
    alert_notes: z.array(alertNoteSchema),
    pagination_meta: z.object({ after: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export const listAlertNotesOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listAlertNotesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_alert_notes',
    description:
      'List the notes on an alert or alert group in incident.io. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listAlertNotesInputSchema,
    outputSchema: listAlertNotesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listAlertNotesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.alert_id !== undefined) params['alert_id'] = input.alert_id;
      if (input.alert_group_id !== undefined) params['alert_group_id'] = input.alert_group_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      // https://docs.incident.io/api-reference/alert-notes-v1/list
      const response = await platformProxy.get({ endpoint: '/v1/alert_notes', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
