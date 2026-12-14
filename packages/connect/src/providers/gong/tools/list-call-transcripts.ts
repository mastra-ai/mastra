// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listCallTranscriptsInputSchema = z.object({
  fromDateTime: z.string().optional().describe('Start date in ISO 8601 UTC format. Example: "2026-01-01T00:00:00Z"'),
  toDateTime: z.string().optional().describe('End date in ISO 8601 UTC format. Example: "2026-01-01T00:00:00Z"'),
  workspaceId: z.string().optional().describe('Workspace ID to filter by. Example: "7273476131570014205"'),
  callIds: z.array(z.string()).optional().describe('Specific call IDs to retrieve transcripts for.'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const SentenceSchema = z.object({
  start: z.number().nullish(),
  end: z.number().nullish(),
  text: z.string().nullish(),
});

const MonologueSchema = z.object({
  speakerId: z.string().nullish(),
  topic: z.string().nullish(),
  sentences: z.array(SentenceSchema).nullish(),
});

const CallTranscriptItemSchema = z.object({
  callId: z.string().nullish(),
  transcript: z.array(MonologueSchema).nullish(),
});

export const listCallTranscriptsOutputSchema = z.object({
  callTranscripts: z.array(CallTranscriptItemSchema).nullable(),
  nextCursor: z.string().nullish(),
  totalRecords: z.number().nullish(),
  currentPageSize: z.number().nullish(),
});

const GongErrorSchema = z
  .object({
    response: z
      .object({
        status: z.number(),
        data: z
          .object({
            errors: z.array(z.string()),
          })
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

const ProviderResponseSchema = z.object({
  callTranscripts: z.array(CallTranscriptItemSchema).nullish(),
  records: z
    .object({
      totalRecords: z.number().nullish(),
      currentPageSize: z.number().nullish(),
      cursor: z.string().nullish(),
    })
    .nullish(),
});

export function listCallTranscriptsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_call_transcripts',
    description: 'List call transcripts from Gong using date-range or other filters.',
    inputSchema: listCallTranscriptsInputSchema,
    outputSchema: listCallTranscriptsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listCallTranscriptsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const filter: Record<string, unknown> = {};
      if (input.fromDateTime !== undefined) {
        filter['fromDateTime'] = input.fromDateTime;
      }
      if (input.toDateTime !== undefined) {
        filter['toDateTime'] = input.toDateTime;
      }
      if (input.workspaceId !== undefined) {
        filter['workspaceId'] = input.workspaceId;
      }
      if (input.callIds !== undefined && input.callIds.length > 0) {
        filter['callIds'] = input.callIds;
      }

      const body: Record<string, unknown> = { filter };
      if (input.cursor !== undefined) {
        body['cursor'] = input.cursor;
      }

      let response;
      // @allowTryCatch Gong returns 404 with "No calls found" when the filter matches no calls. We treat this as a valid empty result rather than an error.
      try {
        response = await platformProxy.post({
          // https://help.gong.io/docs/what-the-gong-api-provides
          endpoint: '/v2/calls/transcript',
          data: body,
          retries: 3,
        });
      } catch (error) {
        const parsedError = GongErrorSchema.safeParse(error);
        if (
          parsedError.success &&
          parsedError.data.response.status === 404 &&
          parsedError.data.response.data !== undefined &&
          parsedError.data.response.data.errors.some(e => e.includes('No calls found'))
        ) {
          return {
            callTranscripts: [],
            totalRecords: 0,
            currentPageSize: 0,
          };
        }
        throw error;
      }

      if (
        response.status === 404 &&
        typeof response.data === 'object' &&
        response.data !== null &&
        'errors' in response.data &&
        Array.isArray(response.data.errors) &&
        response.data.errors.some((e: unknown) => typeof e === 'string' && e.includes('No calls found'))
      ) {
        return {
          callTranscripts: [],
          totalRecords: 0,
          currentPageSize: 0,
        };
      }

      const parsedResponse = ProviderResponseSchema.safeParse(response.data);
      if (!parsedResponse.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response format from Gong API.',
        });
      }

      const data = parsedResponse.data;
      return {
        callTranscripts: data.callTranscripts || [],
        ...(data.records?.cursor !== undefined && { nextCursor: data.records.cursor }),
        ...(data.records?.totalRecords !== undefined && { totalRecords: data.records.totalRecords }),
        ...(data.records?.currentPageSize !== undefined && { currentPageSize: data.records.currentPageSize }),
      };
    },
  });
}
