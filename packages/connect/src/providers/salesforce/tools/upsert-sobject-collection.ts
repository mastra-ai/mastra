// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const RecordSchema = z.object({}).passthrough().describe('Record fields including the external ID field');

export const upsertSobjectCollectionInputSchema = z.object({
  version: z.string().describe('API version. Example: "v63.0"'),
  sobject: z.string().describe('sObject type. Example: "Account"'),
  externalIdFieldName: z.string().describe('External ID field name. Example: "External_Id__c"'),
  records: z.array(RecordSchema).min(1).describe('Array of records to upsert'),
  allOrNone: z.boolean().optional().describe('Whether to treat all records as a single transaction'),
});

const ResultSchema = z.object({
  id: z.string().nullable().optional().describe('Record ID; null when this record failed.'),
  success: z.boolean().describe('Whether the operation succeeded'),
  created: z.boolean().optional().describe('Whether a new record was created'),
  errors: z.array(z.object({}).passthrough()).optional().describe('Error details if operation failed'),
});

export const upsertSobjectCollectionOutputSchema = z.object({
  results: z.array(ResultSchema).describe('Results for each record in the request'),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const upsertSobjectCollectionInputSchemaChecked = upsertSobjectCollectionInputSchema.extend({
  version: upsertSobjectCollectionInputSchema.shape['version']
    .regex(/^v\d{2,3}\.\d$/, 'version must be a Salesforce REST API version like "v63.0"')
    .describe(upsertSobjectCollectionInputSchema.shape['version'].description ?? ''),
});

export function upsertSobjectCollectionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_upsert_sobject_collection',
    description: 'Upsert multiple records using external IDs in one collection request',
    inputSchema: upsertSobjectCollectionInputSchemaChecked,
    outputSchema: upsertSobjectCollectionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof upsertSobjectCollectionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.patch({
        // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_sobjects_collections_upsert.htm
        endpoint: `/services/data/${encodeURIComponent(input.version)}/composite/sobjects/${encodeURIComponent(input.sobject)}/${encodeURIComponent(input.externalIdFieldName)}`,
        data: {
          records: input.records,
          ...(input.allOrNone !== undefined && { allOrNone: input.allOrNone }),
        },
        retries: 10,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'no_data',
          message: 'No data returned from Salesforce',
        });
      }

      const results = z.array(ResultSchema).parse(response.data);

      return {
        results,
      };
    },
  });
}
