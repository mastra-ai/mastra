// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getRecordInputSchema = z.object({
  sObject: z.string().describe('The Salesforce object type. Example: "Account", "Contact", "Opportunity"'),
  recordId: z.string().describe('The Salesforce record ID. Example: "001D000000INjVe"'),
  fields: z
    .array(z.string())
    .optional()
    .describe('Optional list of fields to retrieve. If omitted, all accessible fields are returned.'),
});

export const getRecordOutputSchema = z.object({}).passthrough();

export function getRecordTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_get_record',
    description: 'Retrieve a Salesforce record by object type and record ID',
    inputSchema: getRecordInputSchema,
    outputSchema: getRecordOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getRecordOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // Build the fields query parameter if provided
      const params: Record<string, string> = {};
      if (input.fields && input.fields.length > 0) {
        params['fields'] = input.fields.join(',');
      }

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_retrieve_get.htm
      const response = await platformProxy.get({
        endpoint: `/services/data/v62.0/sobjects/${encodeURIComponent(input.sObject)}/${encodeURIComponent(input.recordId)}`,
        params,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Record not found for ${input.sObject} with ID ${input.recordId}`,
          sObject: input.sObject,
          recordId: input.recordId,
        });
      }

      const validated = getRecordOutputSchema.parse(response.data);
      return validated;
    },
  });
}
