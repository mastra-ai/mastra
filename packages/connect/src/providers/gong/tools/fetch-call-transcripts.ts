// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const fetchCallTranscriptsInputSchema = z.object({
  from: z.string().optional().describe('Start of date range filter. ISO 8601 string. Example: "2026-01-01T00:00:00Z"'),
  to: z.string().optional().describe('End of date range filter. ISO 8601 string. Example: "2026-01-31T23:59:59Z"'),
  workspaceId: z
    .string()
    .optional()
    .describe('Filter transcripts to a specific Gong workspace. Example: "623457276584334"'),
  callIds: z.array(z.string()).optional().describe('Filter to specific call IDs. Example: ["123456789"]'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const SentenceSchema = z
  .object({
    start: z.number().nullish(),
    end: z.number().nullish(),
    text: z.string().nullish(),
  })
  .passthrough();

const TranscriptBlockSchema = z
  .object({
    speakerId: z.string().nullish(),
    topic: z.string().nullish(),
    sentences: z.array(SentenceSchema).nullish(),
  })
  .passthrough();

const CallTranscriptSchema = z
  .object({
    callId: z.string().nullish(),
    transcript: z.array(TranscriptBlockSchema).nullish(),
  })
  .passthrough();

export const fetchCallTranscriptsOutputSchema = z.object({
  transcripts: z.array(CallTranscriptSchema).describe('Transcript data for the returned page').nullable(),
  nextCursor: z
    .string()
    .nullish()
    .describe('Pass this cursor to the next call to retrieve the following page. Absent when there are no more pages.'),
  totalRecords: z.number().nullish().describe('Total number of matching transcripts across all pages'),
});

const AxiosErrorSchema = z.object({
  response: z.object({ status: z.number(), data: z.unknown().optional() }).optional(),
  status: z.number().optional(),
});

function isHttpErrorWithStatus(error: unknown, status: number): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if ('status' in error && error.status === status) return true;
  if (!('response' in error) || typeof error.response !== 'object' || error.response === null) return false;
  return 'status' in error.response && error.response.status === status;
}

export function fetchCallTranscriptsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_fetch_call_transcripts',
    description:
      'Fetch a page of Gong call transcripts, optionally filtered by date range, workspace, or call IDs. Use the returned nextCursor to retrieve subsequent pages.',
    inputSchema: fetchCallTranscriptsInputSchema,
    outputSchema: fetchCallTranscriptsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof fetchCallTranscriptsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      if (!input.from && !input.to && !input.callIds && !input.workspaceId && !input.cursor) {
        throw new platformProxy.ActionError({
          type: 'invalid_input',
          message: 'At least one filter must be provided: from, to, callIds, workspaceId, or cursor.',
        });
      }

      const filter: Record<string, unknown> = {
        ...(input.from && { fromDateTime: new Date(input.from).toISOString() }),
        ...(input.to && { toDateTime: new Date(input.to).toISOString() }),
        ...(input.workspaceId && { workspaceId: input.workspaceId }),
        ...(input.callIds && input.callIds.length > 0 && { callIds: input.callIds }),
      };

      const body: Record<string, unknown> = {
        filter,
        ...(input.cursor && { cursor: input.cursor }),
      };

      const emptyResult: z.infer<typeof fetchCallTranscriptsOutputSchema> = { transcripts: [] };

      // @allowTryCatch
      // Gong returns HTTP 404 with "No calls found" when no transcripts match the filter — treat as empty.
      try {
        // https://app.gong.io/settings/api/documentation#post-/v2/calls/transcript
        const response = await platformProxy.post({
          endpoint: '/v2/calls/transcript',
          data: body,
          retries: 3,
        });

        const rawData = response.data;
        if (!rawData) {
          return emptyResult;
        }

        const rawTranscripts = Array.isArray(rawData.callTranscripts) ? rawData.callTranscripts : [];
        const parsed = z.array(CallTranscriptSchema).safeParse(rawTranscripts);
        const transcripts = parsed.success ? parsed.data : [];

        return {
          transcripts,
          ...(rawData.records?.cursor && { nextCursor: rawData.records.cursor }),
          ...(rawData.records?.totalRecords !== undefined && { totalRecords: rawData.records.totalRecords }),
        };
      } catch (error: unknown) {
        if (isHttpErrorWithStatus(error, 404)) {
          const parsedErr = AxiosErrorSchema.safeParse(error);
          const data = parsedErr.success ? parsedErr.data.response?.data : undefined;
          const parsed = z.object({ errors: z.array(z.string()).optional() }).safeParse(data);
          if (!parsed.success || !parsed.data.errors || parsed.data.errors.some(e => e.includes('No calls found'))) {
            return emptyResult;
          }
        }
        throw error;
      }
    },
  });
}
