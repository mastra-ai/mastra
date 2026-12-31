// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteAlertAttachmentInputSchema = z.object({
  id: z.string().min(1).describe('The ID of the attachment.'),
});

export const deleteAlertAttachmentOutputSchema = z.object({});

export function deleteAlertAttachmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_delete_alert_attachment',
    description: 'Remove an attachment from an alert in incident.io. The linked resource itself is not changed.',
    inputSchema: deleteAlertAttachmentInputSchema,
    outputSchema: deleteAlertAttachmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteAlertAttachmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      await platformProxy.delete({ endpoint: `/v2/alert_attachments/${encodeURIComponent(input.id)}`, retries: 3 });
      return {};
    },
  });
}
