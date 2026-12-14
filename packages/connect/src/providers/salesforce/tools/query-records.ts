// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const queryRecordsInputSchema = z.object({
  version: z.string().optional().describe('Salesforce API version. Example: "v63.0". Defaults to v63.0.'),
  soql: z.string().describe('SOQL query string. Example: "SELECT Id, Name FROM Account LIMIT 10"'),
});

const ProviderRecordSchema = z.record(z.string(), z.unknown());

const ProviderQueryResponseSchema = z.object({
  totalSize: z.number(),
  done: z.boolean(),
  records: z.array(ProviderRecordSchema),
  nextRecordsUrl: z.string().optional(),
});

export const queryRecordsOutputSchema = z.object({
  totalSize: z.number(),
  done: z.boolean(),
  records: z.array(z.record(z.string(), z.unknown())),
  nextRecordsUrl: z.string().optional(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const queryRecordsInputSchemaChecked = queryRecordsInputSchema.extend({
  version: queryRecordsInputSchema.shape['version']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'version must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(queryRecordsInputSchema.shape['version'].description ?? ''),
});

export function queryRecordsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_query_records',
    description: 'Run a SOQL query and return matching records',
    inputSchema: queryRecordsInputSchemaChecked,
    outputSchema: queryRecordsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof queryRecordsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const version = input.version || 'v63.0';
      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_query.htm
      const response = await platformProxy.get({
        endpoint: `/services/data/${encodeURIComponent(version)}/query`,
        params: {
          q: input.soql,
        },
        retries: 3,
      });

      const result = ProviderQueryResponseSchema.parse(response.data);

      return {
        totalSize: result.totalSize,
        done: result.done,
        records: result.records,
        ...(result.nextRecordsUrl !== undefined && { nextRecordsUrl: result.nextRecordsUrl }),
      };
    },
  });
}
