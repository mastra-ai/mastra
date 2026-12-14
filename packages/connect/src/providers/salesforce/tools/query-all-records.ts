// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const queryAllRecordsInputSchema = z.object({
  query: z.string().describe('SOQL query string. Example: "SELECT Id, Name FROM Account"'),
  apiVersion: z
    .string()
    .optional()
    .describe('Salesforce API version. Example: "v60.0". If omitted, uses the connection default.'),
});

const RecordSchema = z.record(z.string(), z.unknown());

const ProviderQueryAllResponseSchema = z.object({
  totalSize: z.number(),
  done: z.boolean(),
  records: z.array(RecordSchema),
  nextRecordsUrl: z.string().optional().nullable(),
});

const RecordOutputSchema = z.record(z.string(), z.unknown());

export const queryAllRecordsOutputSchema = z.object({
  totalSize: z.number(),
  done: z.boolean(),
  records: z.array(RecordOutputSchema),
  nextRecordsUrl: z.string().optional(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const queryAllRecordsInputSchemaChecked = queryAllRecordsInputSchema.extend({
  apiVersion: queryAllRecordsInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(queryAllRecordsInputSchema.shape['apiVersion'].description ?? ''),
});

export function queryAllRecordsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_query_all_records',
    description: 'Run a SOQL query that also includes deleted and archived records.',
    inputSchema: queryAllRecordsInputSchemaChecked,
    outputSchema: queryAllRecordsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof queryAllRecordsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const version = input.apiVersion || 'v60.0';

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_queryall.htm
      const response = await platformProxy.get({
        endpoint: `/services/data/${version}/queryAll`,
        params: {
          q: input.query,
        },
        retries: 3,
      });

      const rawData = ProviderQueryAllResponseSchema.parse(response.data);

      return {
        totalSize: rawData.totalSize,
        done: rawData.done,
        records: rawData.records,
        ...(rawData.nextRecordsUrl != null &&
          rawData.nextRecordsUrl !== undefined && { nextRecordsUrl: rawData.nextRecordsUrl }),
      };
    },
  });
}
