// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { attachmentResourceTypes, incidentAttachmentSchema } from '../attachment.js';

export const listIncidentAttachmentsInputSchema = z
  .object({
    incident_id: z.string().min(1).optional(),
    external_id: z
      .string()
      .min(1)
      .optional()
      .describe('The ID of the resource in the external system. Requires resource_type.'),
    resource_type: z.enum([...attachmentResourceTypes, 'scrubbed']).optional(),
  })
  .refine(
    value =>
      value.incident_id !== undefined
        ? value.external_id === undefined && value.resource_type === undefined
        : value.external_id !== undefined && value.resource_type !== undefined,
    { message: 'Provide either incident_id, or both external_id and resource_type.' },
  );

const ProviderResponseSchema = z.object({ incident_attachments: z.array(incidentAttachmentSchema) }).passthrough();

export const listIncidentAttachmentsOutputSchema = ProviderResponseSchema;

export function listIncidentAttachmentsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_incident_attachments',
    description:
      'List the resources attached to an incident in incident.io, or find the incidents a given external resource is attached to.',
    inputSchema: listIncidentAttachmentsInputSchema,
    outputSchema: listIncidentAttachmentsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listIncidentAttachmentsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      if (input.incident_id !== undefined) params['incident_id'] = input.incident_id;
      if (input.external_id !== undefined) params['external_id'] = input.external_id;
      if (input.resource_type !== undefined) params['resource_type'] = input.resource_type;
      const response = await platformProxy.get({ endpoint: '/v1/incident_attachments', params, retries: 3 });
      return ProviderResponseSchema.parse(response.data);
    },
  });
}
