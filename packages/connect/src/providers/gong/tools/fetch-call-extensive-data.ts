// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const ContentSelectorSchema = z.object({
  context: z.string().optional(),
  contextTiming: z.array(z.string()).optional(),
  exposedFields: z
    .object({
      parties: z.boolean().optional(),
      media: z.boolean().optional(),
      collaboration: z
        .object({
          publicComments: z.boolean().optional(),
        })
        .optional(),
      content: z
        .object({
          pointsOfInterest: z.boolean().optional(),
          structure: z.boolean().optional(),
          topics: z.boolean().optional(),
          trackers: z.boolean().optional(),
          brief: z.boolean().optional(),
          outline: z.boolean().optional(),
          highlights: z.boolean().optional(),
          callOutcome: z.boolean().optional(),
          keyPoints: z.boolean().optional(),
        })
        .optional(),
      interaction: z
        .object({
          personInteractionStats: z.boolean().optional(),
          questions: z.boolean().optional(),
          speakers: z.boolean().optional(),
          video: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const fetchCallExtensiveDataInputSchema = z.object({
  callIds: z.array(z.string()).optional().describe('Array of call IDs to filter by. Example: ["123456789"]'),
  fromDateTime: z
    .string()
    .optional()
    .describe('Start of date range filter. ISO 8601 UTC string. Example: "2026-01-01T00:00:00Z"'),
  toDateTime: z
    .string()
    .optional()
    .describe('End of date range filter. ISO 8601 UTC string. Example: "2026-01-31T23:59:59Z"'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
  contentSelector: ContentSelectorSchema.optional().describe('Controls which fields are returned in the response.'),
});

const CallSchema = z.object({}).passthrough();

const ProviderResponseSchema = z
  .object({
    calls: z.array(CallSchema).nullish(),
    cursor: z.string().nullish(),
    records: z
      .object({
        totalRecords: z.number().nullish(),
        currentPageSize: z.number().nullish(),
      })
      .nullish(),
  })
  .passthrough();

export const fetchCallExtensiveDataOutputSchema = z.object({
  calls: z.array(z.object({}).passthrough()).nullable(),
  cursor: z.string().nullish(),
  totalRecords: z.number().nullish(),
  currentPageSize: z.number().nullish(),
});

function isProviderError(error: unknown): error is { response: { status: number; data: unknown } } {
  return (
    error !== null &&
    typeof error === 'object' &&
    'response' in error &&
    error.response !== null &&
    typeof error.response === 'object' &&
    'status' in error.response &&
    typeof error.response.status === 'number'
  );
}

const ProviderErrorSchema = z.object({
  errors: z.array(z.string()).optional(),
});

export function fetchCallExtensiveDataTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_fetch_call_extensive_data',
    description:
      'Fetch detailed Gong call data including content, interaction, and collaboration fields for specific calls.',
    inputSchema: fetchCallExtensiveDataInputSchema,
    outputSchema: fetchCallExtensiveDataOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof fetchCallExtensiveDataOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const hasCallIds = Array.isArray(input.callIds) && input.callIds.length > 0;
      if (!hasCallIds && !input.fromDateTime && !input.toDateTime) {
        throw new platformProxy.ActionError({
          type: 'invalid_input',
          message: 'At least one filter must be provided: callIds (non-empty), fromDateTime, or toDateTime.',
        });
      }

      const filter: Record<string, unknown> = {};
      if (hasCallIds) {
        filter['callIds'] = input.callIds;
      }
      if (input.fromDateTime) {
        filter['fromDateTime'] = input.fromDateTime;
      }
      if (input.toDateTime) {
        filter['toDateTime'] = input.toDateTime;
      }

      const contentSelector = input.contentSelector ?? {
        exposedFields: {
          parties: true,
          content: {
            topics: true,
            trackers: true,
            highlights: true,
            pointsOfInterest: true,
            structure: true,
            brief: true,
            outline: true,
            callOutcome: true,
            keyPoints: true,
          },
          interaction: {
            speakers: true,
            questions: true,
            personInteractionStats: true,
            video: true,
          },
          collaboration: {
            publicComments: true,
          },
          media: true,
        },
      };

      const body = {
        filter,
        contentSelector,
        ...(input.cursor !== undefined && { cursor: input.cursor }),
      };

      let response;
      // @allowTryCatch Handle the 404 "No calls found" response as a valid empty result
      try {
        // https://help.gong.io/docs/what-the-gong-api-provides
        response = await platformProxy.post({
          endpoint: '/v2/calls/extensive',
          data: body,
          retries: 3,
        });
      } catch (error) {
        if (isProviderError(error) && error.response.status === 404) {
          const errorData = ProviderErrorSchema.safeParse(error.response.data);
          if (errorData.success && errorData.data.errors?.some(e => e.includes('No calls found'))) {
            return {
              calls: [],
            };
          }
        }
        throw error;
      }

      const providerResponse = ProviderResponseSchema.safeParse(response.data);
      if (!providerResponse.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Invalid response structure from Gong API.',
        });
      }

      const data = providerResponse.data;
      return {
        calls: data.calls ?? [],
        ...(data.cursor !== undefined && { cursor: data.cursor }),
        ...(data.records?.totalRecords !== undefined && { totalRecords: data.records.totalRecords }),
        ...(data.records?.currentPageSize !== undefined && { currentPageSize: data.records.currentPageSize }),
      };
    },
  });
}
