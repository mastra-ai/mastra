// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getStatsActivityAggregateInputSchema = z.object({
  userIds: z.array(z.string()).describe('Gong user IDs to retrieve activity for. Example: ["7254376376091929519"]'),
  referenceDate: z
    .string()
    .describe('The specific date for which to retrieve activity, in YYYY-MM-DD format. Example: "2026-06-01"'),
});

const AggregateActivityStatsSchema = z.object({
  callsAsHost: z.number().nullish(),
  callsGaveFeedback: z.number().nullish(),
  callsRequestedFeedback: z.number().nullish(),
  callsReceivedFeedback: z.number().nullish(),
  ownCallsListenedTo: z.number().nullish(),
  othersCallsListenedTo: z.number().nullish(),
  callsSharedInternally: z.number().nullish(),
  callsSharedExternally: z.number().nullish(),
  callsScorecardsFilled: z.number().nullish(),
  callsScorecardsReceived: z.number().nullish(),
  callsAttended: z.number().nullish(),
  callsCommentsGiven: z.number().nullish(),
  callsCommentsReceived: z.number().nullish(),
  callsMarkedAsFeedbackGiven: z.number().nullish(),
  callsMarkedAsFeedbackReceived: z.number().nullish(),
});

const UserAggregateActivitySchema = z.object({
  userId: z.string().optional(),
  userEmailAddress: z.string().nullish(),
  userAggregateActivityStats: AggregateActivityStatsSchema.nullish(),
  timeZone: z.string().nullish(),
  fromDateTime: z.string().nullish(),
  toDateTime: z.string().nullish(),
});

const RecordsSchema = z.object({
  totalRecords: z.number().nullish(),
  currentPageSize: z.number().nullish(),
  currentPageNumber: z.number().nullish(),
  cursor: z.string().nullish(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  records: RecordsSchema.nullish(),
  usersAggregateActivityStats: z.array(UserAggregateActivitySchema).nullish(),
});

export const getStatsActivityAggregateOutputSchema = z.object({
  requestId: z.string().optional(),
  records: RecordsSchema.nullish(),
  usersAggregateActivityStats: z.array(UserAggregateActivitySchema).nullish(),
});

export function getStatsActivityAggregateTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_stats_activity_aggregate',
    description: 'Retrieve aggregated activity statistics for defined users on a specific date.',
    inputSchema: getStatsActivityAggregateInputSchema,
    outputSchema: getStatsActivityAggregateOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getStatsActivityAggregateOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/apidocs/retrieve-aggregated-activity-for-defined-users-by-date-v2statsactivityaggregate
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.referenceDate)) {
        throw new platformProxy.ActionError({
          type: 'invalid_input',
          message: 'referenceDate must be in YYYY-MM-DD format. Example: "2026-06-01"',
        });
      }
      const fromDate = input.referenceDate;
      const toDateObj = new Date(`${input.referenceDate}T00:00:00Z`);
      toDateObj.setUTCDate(toDateObj.getUTCDate() + 1);
      const toDate = toDateObj.toISOString().split('T')[0];

      // @allowTryCatch - Stats endpoints are plan-gated and may return 401 or 404.
      // Returning an empty result instead of hard-failing keeps the action usable across plan tiers.
      try {
        const response = await platformProxy.post({
          endpoint: '/v2/stats/activity/aggregate',
          data: {
            filter: {
              fromDate: fromDate,
              toDate: toDate,
              userIds: input.userIds,
            },
          },
          retries: 3,
        });

        const rawData = response.data;
        if (
          rawData !== null &&
          typeof rawData === 'object' &&
          'errors' in rawData &&
          Array.isArray(rawData.errors) &&
          rawData.errors.length > 0
        ) {
          return {
            usersAggregateActivityStats: [],
          };
        }

        const providerResponse = ProviderResponseSchema.parse(rawData);

        return {
          ...(providerResponse.requestId !== undefined && { requestId: providerResponse.requestId }),
          ...(providerResponse.records !== undefined && { records: providerResponse.records }),
          ...(providerResponse.usersAggregateActivityStats !== undefined && {
            usersAggregateActivityStats: providerResponse.usersAggregateActivityStats,
          }),
        };
      } catch (error) {
        if (error instanceof Error && 'status' in error && (error.status === 401 || error.status === 404)) {
          return {
            usersAggregateActivityStats: [],
          };
        }
        throw error;
      }
    },
  });
}
