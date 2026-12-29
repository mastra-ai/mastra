// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertTarget, alertTargetMessage, hasOneAlertTarget } from '../alert-target.js';
import { alertAttachmentSchema } from '../attachment.js';

export const createAlertAttachmentInputSchema = z.object({
  body: z
    .object({ ...alertTarget, url: z.string().url(), title: z.string().min(1).optional() })
    .refine(hasOneAlertTarget, alertTargetMessage),
});

export const createAlertAttachmentOutputSchema = z.object({ alert_attachment: alertAttachmentSchema }).passthrough();

export function createAlertAttachmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_create_alert_attachment',
    description:
      'Attach a URL, such as a pull request, ticket, dashboard or log search, to an alert or alert group in incident.io. Fails if the URL is already attached.',
    inputSchema: createAlertAttachmentInputSchema,
    outputSchema: createAlertAttachmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createAlertAttachmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({ endpoint: '/v2/alert_attachments', data: input.body, retries: 0 });
      return createAlertAttachmentOutputSchema.parse(response.data);
    },
  });
}
