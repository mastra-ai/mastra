// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertNoteId, alertNoteResponseSchema } from '../alert-note.js';

export const getAlertNoteInputSchema = z.object({ id: alertNoteId });

export const getAlertNoteOutputSchema = alertNoteResponseSchema;

export function getAlertNoteTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_get_alert_note',
    description: 'Get an alert note in incident.io.',
    inputSchema: getAlertNoteInputSchema,
    outputSchema: getAlertNoteOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getAlertNoteOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        endpoint: `/v1/alert_notes/${encodeURIComponent(input.id)}`,
        retries: 3,
      });
      return alertNoteResponseSchema.parse(response.data);
    },
  });
}
