// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getScorecardInputSchema = z.object({
  scorecardId: z.string().describe('The identifier of the scorecard. Example: "9067931441193858457"'),
});

const QuestionOptionSchema = z.object({
  id: z.number().int(),
  text: z.string().nullable(),
});

const QuestionSchema = z.object({
  questionId: z.string(),
  questionRevisionId: z.string().nullish(),
  questionText: z.string().nullish(),
  isOverall: z.boolean().nullish(),
  questionType: z.string().nullish(),
  answerGuide: z.string().nullish(),
  minRange: z.string().nullish(),
  maxRange: z.string().nullish(),
  answerOptions: z.array(QuestionOptionSchema).nullish(),
});

const ScorecardSchema = z.object({
  scorecardId: z.string(),
  scorecardName: z.string().nullish(),
  workspaceId: z.string().nullish(),
  enabled: z.boolean().nullish(),
  updaterUserId: z.string().nullish(),
  created: z.string().nullish(),
  updated: z.string().nullish(),
  reviewMethod: z.string().nullish(),
  questions: z.array(QuestionSchema).nullish(),
});

const ListResponseSchema = z.object({
  requestId: z.string().optional(),
  scorecards: z.array(ScorecardSchema).nullish(),
});

export const getScorecardOutputSchema = ScorecardSchema;

export function getScorecardTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_scorecard',
    description: 'Retrieve a single scorecard from Gong.',
    inputSchema: getScorecardInputSchema,
    outputSchema: getScorecardOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getScorecardOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/apidocs/retrieve-scorecards-details-v2settingsscorecards
        endpoint: '/v2/settings/scorecards',
        retries: 3,
      });

      const parsed = ListResponseSchema.parse(response.data);
      const scorecard = parsed.scorecards?.find(s => s.scorecardId === input.scorecardId);

      if (!scorecard) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Scorecard with ID ${input.scorecardId} not found.`,
        });
      }

      return scorecard;
    },
  });
}
