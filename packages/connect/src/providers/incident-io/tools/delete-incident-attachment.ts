// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteIncidentAttachmentInputSchema = z.object({
  id: z.string().min(1).describe('The ID of the attachment.'),
});

export const deleteIncidentAttachmentOutputSchema = z.object({});

export function deleteIncidentAttachmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_delete_incident_attachment',
    description: 'Remove an attachment from an incident in incident.io. The linked resource itself is not changed.',
    inputSchema: deleteIncidentAttachmentInputSchema,
    outputSchema: deleteIncidentAttachmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteIncidentAttachmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      await platformProxy.delete({ endpoint: `/v1/incident_attachments/${encodeURIComponent(input.id)}`, retries: 3 });
      return {};
    },
  });
}
