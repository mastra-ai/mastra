// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getTrackerInputSchema = z.object({
  trackerId: z.string().describe('The unique identifier of the tracker. Example: "7686842637000665959"'),
});

const LanguageKeywordSchema = z.object({
  language: z.string().nullable(),
  keywords: z.array(z.string()).nullable(),
  includeRelatedForms: z.boolean().nullable(),
});

const TrackerSchema = z.object({
  trackerId: z.string(),
  trackerName: z.string().nullable(),
  workspaceId: z.string().nullish(),
  languageKeywords: z.array(LanguageKeywordSchema).nullable(),
  affiliation: z.string().nullable(),
  partOfQuestion: z.boolean().nullable(),
  saidAt: z.string().nullable(),
  saidAtInterval: z.number().nullish(),
  saidAtUnit: z.string().nullish(),
  saidInTopics: z.array(z.string()).nullable(),
  filterQuery: z.string().nullish(),
  created: z.string().nullable(),
  creatorUserId: z.string().nullish(),
  updated: z.string().nullable(),
  updaterUserId: z.string().nullish(),
});

const ListResponseSchema = z.object({
  requestId: z.string().optional(),
  keywordTrackers: z.array(TrackerSchema).nullish(),
  records: z.object({ cursor: z.string().nullish() }).nullish(),
});

export const getTrackerOutputSchema = TrackerSchema;

export function getTrackerTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_tracker',
    description: 'Retrieve a single keyword tracker from Gong.',
    inputSchema: getTrackerInputSchema,
    outputSchema: getTrackerOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getTrackerOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      let cursor: string | undefined;

      while (true) {
        const response = await platformProxy.get({
          // https://help.gong.io/docs/retrieve-tracker-details
          endpoint: '/v2/settings/trackers',
          params: {
            ...(cursor !== undefined && { cursor }),
          },
          retries: 3,
        });

        if (!response.data) {
          throw new platformProxy.ActionError({
            type: 'not_found',
            message: 'Tracker not found',
            trackerId: input.trackerId,
          });
        }

        const parsed = ListResponseSchema.parse(response.data);
        const tracker = (parsed.keywordTrackers ?? []).find(t => t.trackerId === input.trackerId);

        if (tracker) {
          return tracker;
        }

        const nextCursor = parsed.records?.cursor;
        if (!nextCursor) {
          break;
        }
        cursor = nextCursor;
      }

      throw new platformProxy.ActionError({
        type: 'not_found',
        message: 'Tracker not found',
        trackerId: input.trackerId,
      });
    },
  });
}
