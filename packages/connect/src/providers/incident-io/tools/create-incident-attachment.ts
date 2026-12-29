// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { attachmentResourceTypes, incidentAttachmentSchema } from '../attachment.js';

export const createIncidentAttachmentInputSchema = z.object({
  body: z.object({
    incident_id: z.string().min(1),
    resource: z
      .object({
        resource_type: z.enum(attachmentResourceTypes),
        url: z.string().url().optional().describe('The URL of the resource. Provide this or external_id, not both.'),
        external_id: z
          .string()
          .min(1)
          .optional()
          .describe('The ID of the resource in the external system. Provide this or url, not both.'),
        title: z.string().min(1).optional().describe('Only for arbitrary_url.'),
        emoji: z.string().min(1).optional().describe('Emoji shortcode without colons. Only for arbitrary_url.'),
      })
      .refine(value => (value.url === undefined) !== (value.external_id === undefined), {
        message: 'Provide exactly one of url or external_id.',
      })
      .refine(value => value.resource_type !== 'arbitrary_url' || value.url !== undefined, {
        message: 'arbitrary_url needs a url.',
      })
      .refine(
        value => value.resource_type === 'arbitrary_url' || (value.title === undefined && value.emoji === undefined),
        { message: 'title and emoji are only supported for arbitrary_url.' },
      ),
  }),
});

export const createIncidentAttachmentOutputSchema = z
  .object({ incident_attachment: incidentAttachmentSchema })
  .passthrough();

export function createIncidentAttachmentTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_create_incident_attachment',
    description:
      'Attach an external resource to an incident in incident.io. Use the arbitrary_url resource type for a link that has no integration, such as a dashboard or log search.',
    inputSchema: createIncidentAttachmentInputSchema,
    outputSchema: createIncidentAttachmentOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createIncidentAttachmentOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({ endpoint: '/v1/incident_attachments', data: input.body, retries: 0 });
      return createIncidentAttachmentOutputSchema.parse(response.data);
    },
  });
}
