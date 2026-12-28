// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertNoteContent, alertNoteResponseSchema } from '../alert-note.js';
import { alertTarget, alertTargetMessage, hasOneAlertTarget } from '../alert-target.js';

export const createAlertNoteInputSchema = z.object({
  body: z.object({ ...alertTarget, content: alertNoteContent }).refine(hasOneAlertTarget, alertTargetMessage),
});

export const createAlertNoteOutputSchema = alertNoteResponseSchema;

export function createAlertNoteTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_create_alert_note',
    description:
      'Add a Markdown note to an alert or alert group in incident.io, where its responders can read it. Calling it again adds a second note; use incident_io_update_alert_note to change one.',
    inputSchema: createAlertNoteInputSchema,
    outputSchema: createAlertNoteOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createAlertNoteOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // No idempotency key in this API, so a replayed request would add the note twice.
      const response = await platformProxy.post({ endpoint: '/v1/alert_notes', data: input.body, retries: 0 });
      return alertNoteResponseSchema.parse(response.data);
    },
  });
}
