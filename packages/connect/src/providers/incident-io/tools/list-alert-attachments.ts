// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertTarget, alertTargetMessage, hasOneAlertTarget } from '../alert-target.js';
import { alertAttachmentSchema } from '../attachment.js';

export const listAlertAttachmentsInputSchema = z
  .object({ ...alertTarget, page_size: z.number().int().min(1).max(250).optional(), after: z.string().optional() })
  .refine(hasOneAlertTarget, alertTargetMessage);

const ProviderResponseSchema = z
  .object({
    alert_attachments: z.array(alertAttachmentSchema),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listAlertAttachmentsOutputSchema = ProviderResponseSchema.extend({ next_cursor: z.string().optional() });

export function listAlertAttachmentsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_alert_attachments',
    description:
      'List the links attached to an alert or alert group in incident.io, newest first. Links on an alert group are not returned for its alerts. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listAlertAttachmentsInputSchema,
    outputSchema: listAlertAttachmentsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listAlertAttachmentsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.alert_id !== undefined) params['alert_id'] = input.alert_id;
      if (input.alert_group_id !== undefined) params['alert_group_id'] = input.alert_group_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/alert_attachments', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
