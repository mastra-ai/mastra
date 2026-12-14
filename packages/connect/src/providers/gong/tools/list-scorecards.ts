// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listScorecardsInputSchema = z.object({
  workspaceId: z.string().optional().describe('Workspace ID to filter scorecards. Example: "7273476131570014205"'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const QuestionOptionSchema = z
  .object({
    id: z.number().optional(),
    text: z.string().nullish(),
  })
  .passthrough();

const QuestionSchema = z
  .object({
    questionId: z.string().nullish(),
    questionRevisionId: z.string().nullish(),
    questionText: z.string().nullish(),
    isOverall: z.boolean().nullish(),
    questionType: z.string().nullish(),
    answerGuide: z.string().nullish(),
    minRange: z.union([z.string(), z.number()]).nullish(),
    maxRange: z.union([z.string(), z.number()]).nullish(),
    answerOptions: z.array(QuestionOptionSchema).nullish(),
  })
  .passthrough();

const ScorecardSchema = z
  .object({
    scorecardId: z.string().nullable(),
    scorecardName: z.string().nullish(),
    workspaceId: z.string().nullish(),
    enabled: z.boolean().nullish(),
    updaterUserId: z.string().nullish(),
    created: z.string().nullish(),
    updated: z.string().nullish(),
    reviewMethod: z.string().nullish(),
    questions: z.array(QuestionSchema).nullish(),
  })
  .passthrough();

const ProviderResponseSchema = z
  .object({
    requestId: z.string().optional(),
    scorecards: z.array(ScorecardSchema).nullish(),
    records: z
      .object({
        totalRecords: z.number().nullish(),
        currentPageSize: z.number().nullish(),
      })
      .nullish(),
    cursor: z.string().nullish(),
  })
  .passthrough();

export const listScorecardsOutputSchema = z.object({
  items: z.array(ScorecardSchema).nullable(),
  nextCursor: z.string().nullish(),
});

export function listScorecardsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_scorecards',
    description: 'List scorecards from Gong',
    inputSchema: listScorecardsInputSchema,
    outputSchema: listScorecardsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listScorecardsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/apidocs/retrieve-scorecards-details-v2settingsscorecards
        endpoint: '/v2/settings/scorecards',
        params: {
          ...(input.workspaceId !== undefined && { workspaceId: input.workspaceId }),
          ...(input.cursor !== undefined && { cursor: input.cursor }),
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);
      const scorecards = providerResponse.scorecards ?? [];

      return {
        items: scorecards,
        ...(providerResponse.cursor !== undefined &&
          providerResponse.cursor !== null &&
          providerResponse.cursor !== '' && {
            nextCursor: providerResponse.cursor,
          }),
      };
    },
  });
}
