// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';
import { alertNoteId } from '../alert-note.js';

export const deleteAlertNoteInputSchema = z.object({ id: alertNoteId });

export const deleteAlertNoteOutputSchema = z.object({});

export function deleteAlertNoteTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_delete_alert_note',
    description: 'Delete an alert note in incident.io.',
    inputSchema: deleteAlertNoteInputSchema,
    outputSchema: deleteAlertNoteOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteAlertNoteOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      await platformProxy.delete({ endpoint: `/v1/alert_notes/${encodeURIComponent(input.id)}`, retries: 3 });
      return {};
    },
  });
}
