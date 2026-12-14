// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const getCallTranscriptInputSchema = z.object({
  callId: z.string().describe('Gong call ID. Example: "7782342274025937895"'),
});

const SentenceSchema = z.object({
  start: z.number().nullable(),
  end: z.number().nullable(),
  text: z.string().nullable(),
});

const MonologueSchema = z.object({
  speakerId: z.string().nullable(),
  topic: z.string().nullish(),
  sentences: z.array(SentenceSchema).nullable(),
});

const CallTranscriptSchema = z.object({
  callId: z.string(),
  transcript: z.array(MonologueSchema).nullable(),
});

export const getCallTranscriptOutputSchema = z.object({
  callId: z.string().nullable(),
  transcript: z.array(MonologueSchema).nullable(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  records: z
    .object({
      totalRecords: z.number().nullable(),
      currentPageSize: z.number().nullable(),
      currentPageNumber: z.number().nullish(),
      cursor: z.string().nullish(),
    })
    .nullish(),
  callTranscripts: z.array(CallTranscriptSchema).nullish(),
});

const ErrorResponseSchema = z.object({
  requestId: z.string().optional(),
  errors: z.array(z.string()).optional(),
});

const AxiosErrorSchema = z.object({
  response: z
    .object({
      status: z.number(),
      data: z.unknown(),
    })
    .optional(),
});

export function getCallTranscriptTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_call_transcript',
    description: 'Retrieve the transcript for a single Gong call.',
    inputSchema: getCallTranscriptInputSchema,
    outputSchema: getCallTranscriptOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCallTranscriptOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://help.gong.io/apidocs/retrieve-transcripts-of-calls-by-date-or-callids-v2callstranscript-2
        endpoint: '/v2/calls/transcript',
        data: {
          filter: {
            callIds: [input.callId],
          },
        },
        retries: 3,
      };

      // @allowTryCatch: Nango throws on HTTP error status codes (e.g. 404), so we catch to normalize the 404 into an empty result.
      try {
        const response = await platformProxy.post(config);

        const providerResponse = ProviderResponseSchema.parse(response.data);
        const callTranscripts = providerResponse.callTranscripts;

        if (!callTranscripts || callTranscripts.length === 0) {
          return {
            callId: input.callId,
            transcript: [],
          };
        }

        const callTranscript = callTranscripts[0];
        if (!callTranscript) {
          return {
            callId: input.callId,
            transcript: [],
          };
        }

        return {
          callId: callTranscript.callId,
          transcript: callTranscript.transcript,
        };
      } catch (error) {
        const axiosError = AxiosErrorSchema.safeParse(error);
        if (axiosError.success && axiosError.data.response) {
          const status = axiosError.data.response.status;
          const responseData = z.unknown().parse(axiosError.data.response.data);
          if (status === 404) {
            const errorBody = ErrorResponseSchema.safeParse(responseData);
            if (errorBody.success && errorBody.data.errors?.some(e => e.includes('No calls found'))) {
              return {
                callId: input.callId,
                transcript: [],
              };
            }
            const errMsg =
              errorBody.success && errorBody.data.errors?.length ? errorBody.data.errors.join(', ') : 'Call not found';
            throw new platformProxy.ActionError({
              type: 'not_found',
              message: errMsg,
              callId: input.callId,
            });
          }
          const errorBody = ErrorResponseSchema.safeParse(responseData);
          const errors =
            errorBody.success && errorBody.data.errors ? errorBody.data.errors : ['Unexpected error from Gong API'];
          throw new platformProxy.ActionError({
            type: 'provider_error',
            message: errors.join(', '),
            callId: input.callId,
            status,
          });
        }
        throw error;
      }
    },
  });
}
