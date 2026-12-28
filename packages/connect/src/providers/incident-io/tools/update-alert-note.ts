// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertNoteContent, alertNoteId, alertNoteResponseSchema } from '../alert-note.js';

export const updateAlertNoteInputSchema = z.object({ id: alertNoteId, body: z.object({ content: alertNoteContent }) });

export const updateAlertNoteOutputSchema = alertNoteResponseSchema;

export function updateAlertNoteTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_update_alert_note',
    description: 'Replace the content of an alert note in incident.io.',
    inputSchema: updateAlertNoteInputSchema,
    outputSchema: updateAlertNoteOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateAlertNoteOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.put({
        endpoint: `/v1/alert_notes/${encodeURIComponent(input.id)}`,
        data: input.body,
        retries: 3,
      });
      return alertNoteResponseSchema.parse(response.data);
    },
  });
}
