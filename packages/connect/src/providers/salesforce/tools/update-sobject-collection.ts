// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const RecordUpdateSchema = z.object({
  attributes: z.object({
    type: z.string().describe('The sObject type. Example: "Account", "Contact"'),
  }),
  id: z.string().describe('The record ID to update. Example: "001xx000003DHP0AAO"'),
});

export const updateSobjectCollectionInputSchema = z.object({
  records: z
    .array(RecordUpdateSchema.passthrough())
    .describe('Array of records to update. Each record must include attributes.type, id, and the fields to update.'),
  allOrNone: z
    .boolean()
    .optional()
    .describe('If true, all records must succeed or all fail. If false, partial success is allowed. Default: false'),
});

const SubresultSchema = z.object({
  id: z.string().nullable().optional(),
  success: z.boolean(),
  errors: z
    .array(
      z.object({
        statusCode: z.string(),
        message: z.string(),
        fields: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

export const updateSobjectCollectionOutputSchema = z.object({
  results: z.array(SubresultSchema),
});

export function updateSobjectCollectionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_update_sobject_collection',
    description: 'Update multiple records in one sObject collection request',
    inputSchema: updateSobjectCollectionInputSchema,
    outputSchema: updateSobjectCollectionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateSobjectCollectionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const records = input.records.map(record => {
        const { attributes, id, ...rest } = record;
        return {
          attributes,
          id,
          ...rest,
        };
      });

      const response = await platformProxy.patch({
        // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_sobjects_collections.htm
        endpoint: '/services/data/v59.0/composite/sobjects',
        data: {
          records: records,
          allOrNone: input.allOrNone ?? false,
        },
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'empty_response',
          message: 'No response data received from Salesforce',
        });
      }

      const results = z.array(SubresultSchema).parse(response.data);

      return {
        results: results,
      };
    },
  });
}
