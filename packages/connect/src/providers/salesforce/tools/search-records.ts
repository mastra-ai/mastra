// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const searchRecordsInputSchema = z.object({
  q: z.string().describe('SOSL search string. Example: FIND {Acme}'),
  apiVersion: z.string().optional().describe('Salesforce API version. Example: v58.0. Defaults to v58.0'),
});

const SearchRecordSchema = z
  .object({
    attributes: z.object({
      type: z.string(),
      url: z.string(),
    }),
    Id: z.string(),
  })
  .passthrough();

const SearchResultsByObjectSchema = z.record(z.string(), z.array(SearchRecordSchema));

export const searchRecordsOutputSchema = z.object({
  searchResults: SearchResultsByObjectSchema,
  totalSize: z.number(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const searchRecordsInputSchemaChecked = searchRecordsInputSchema.extend({
  apiVersion: searchRecordsInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(searchRecordsInputSchema.shape['apiVersion'].description ?? ''),
});

export function searchRecordsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_search_records',
    description: 'Run a SOSL search across searchable Salesforce objects',
    inputSchema: searchRecordsInputSchemaChecked,
    outputSchema: searchRecordsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof searchRecordsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const version = input.apiVersion || 'v58.0';

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_search.htm
      const response = await platformProxy.get({
        endpoint: `/services/data/${encodeURIComponent(version)}/search`,
        params: {
          q: input.q,
        },
        retries: 3,
      });

      const searchResults = SearchResultsByObjectSchema.parse(response.data);

      let totalSize = 0;
      Object.values(searchResults).forEach(records => {
        totalSize += records.length;
      });

      return {
        searchResults,
        totalSize,
      };
    },
  });
}
