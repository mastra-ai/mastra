// Hand-written Mastra addition — not generated from NangoHQ/integration-templates.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listCallTranscriptEntriesInputSchema = z.object({
  call_session_id: z.string().min(1).describe('The ID of the call session, from incident_io_list_call_sessions.'),
  page_size: z.number().int().min(1).max(250).optional(),
  after: z.string().optional(),
});

const ProviderResponseSchema = z
  .object({
    call_transcript_entries: z.array(
      z
        .object({
          id: z.string(),
          participant_name: z.string(),
          content: z.string(),
          medium: z.string(),
          timestamp: z.string(),
        })
        .passthrough(),
    ),
    pagination_meta: z.object({ after: z.string().nullish() }).passthrough().optional(),
  })
  .passthrough();

export const listCallTranscriptEntriesOutputSchema = ProviderResponseSchema.extend({
  next_cursor: z.string().optional(),
});

export function listCallTranscriptEntriesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'incident_io_list_call_transcript_entries',
    description:
      'List what was said, or written in the call chat, on an incident call in incident.io, oldest first. Empty if the organisation has disabled viewing transcripts. Returns one page; pass next_cursor as after to continue.',
    inputSchema: listCallTranscriptEntriesInputSchema,
    outputSchema: listCallTranscriptEntriesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listCallTranscriptEntriesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const params: Record<string, string> = {};
      params['call_session_id'] = input.call_session_id;
      if (input.page_size !== undefined) params['page_size'] = String(input.page_size);
      if (input.after !== undefined) params['after'] = input.after;
      const response = await platformProxy.get({ endpoint: '/v2/call_transcript_entries', params, retries: 3 });
      const data = ProviderResponseSchema.parse(response.data);
      return { ...data, next_cursor: data.pagination_meta?.after || undefined };
    },
  });
}
