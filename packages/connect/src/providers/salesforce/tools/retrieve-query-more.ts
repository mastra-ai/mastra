// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const retrieveQueryMoreInputSchema = z.object({
  nextRecordsUrl: z
    .string()
    .describe(
      'The nextRecordsUrl from a previous query or queryAll response. Example: "/services/data/v62.0/query/01gD00000000abcIAQ-2000"',
    ),
});

const SObjectSchema = z.object({}).passthrough();

const ProviderOutputSchema = z.object({
  done: z.boolean(),
  totalSize: z.number(),
  records: z.array(SObjectSchema),
  nextRecordsUrl: z.string().optional(),
});

export const retrieveQueryMoreOutputSchema = z.object({
  done: z.boolean(),
  totalSize: z.number(),
  records: z.array(SObjectSchema),
  nextRecordsUrl: z.string().optional(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const retrieveQueryMoreInputSchemaChecked = retrieveQueryMoreInputSchema.extend({
  nextRecordsUrl: retrieveQueryMoreInputSchema.shape['nextRecordsUrl']
    .regex(
      /^\/services\/data\/v\d+\.\d+\/query(?:All)?\/[A-Za-z0-9]+-\d+$/,
      'nextRecordsUrl must be the nextRecordsUrl returned by a previous query, query_all, or retrieve_query_more call',
    )
    .describe(retrieveQueryMoreInputSchema.shape['nextRecordsUrl'].description ?? ''),
});

export function retrieveQueryMoreTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_retrieve_query_more',
    description: 'Continue a SOQL query using a nextRecordsUrl locator',
    inputSchema: retrieveQueryMoreInputSchemaChecked,
    outputSchema: retrieveQueryMoreOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof retrieveQueryMoreOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/dome_query.htm
      // Query More Results - use the nextRecordsUrl from a previous query response
      const response = await platformProxy.get({
        endpoint: input.nextRecordsUrl,
        retries: 3,
      });

      const parsed = ProviderOutputSchema.parse(response.data);

      return {
        done: parsed.done,
        totalSize: parsed.totalSize,
        records: parsed.records,
        ...(parsed.nextRecordsUrl !== undefined && { nextRecordsUrl: parsed.nextRecordsUrl }),
      };
    },
  });
}
