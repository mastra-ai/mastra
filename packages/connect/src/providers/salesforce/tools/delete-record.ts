// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteRecordInputSchema = z.object({
  sobject: z.string().describe('The type of sObject to delete. Example: "Account", "Contact", "Opportunity"'),
  recordId: z.string().describe('The Salesforce record ID to delete. Example: "0015000000VALDtAAP"'),
  apiVersion: z.string().optional().describe('API version to use. Defaults to "v63.0".'),
});

export const deleteRecordOutputSchema = z.object({
  success: z.boolean(),
  message: z.string(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const deleteRecordInputSchemaChecked = deleteRecordInputSchema.extend({
  apiVersion: deleteRecordInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(deleteRecordInputSchema.shape['apiVersion'].description ?? ''),
});

export function deleteRecordTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_delete_record',
    description: 'Delete a Salesforce sObject record by type and record ID.',
    inputSchema: deleteRecordInputSchemaChecked,
    outputSchema: deleteRecordOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteRecordOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const version = input.apiVersion || 'v63.0';
      const encodedSobject = encodeURIComponent(input.sobject);
      const encodedRecordId = encodeURIComponent(input.recordId);

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_retrieve.htm
      await platformProxy.delete({
        endpoint: `/services/data/${version}/sobjects/${encodedSobject}/${encodedRecordId}`,
        retries: 3,
      });

      return {
        success: true,
        message: `Successfully deleted ${input.sobject} record with ID ${input.recordId}`,
      };
    },
  });
}
