// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const upsertRecordInputSchema = z.object({
  sObject: z.string().describe('The Salesforce sObject type (e.g., Account, Contact, Lead).'),
  external_id_field: z.string().describe('The name of the external ID field on the sObject (e.g., External_ID__c).'),
  external_id: z.string().describe('The external ID value to upsert.'),
  record_data: z.record(z.string(), z.unknown()).describe('The field data for the record to upsert.'),
  api_version: z.string().optional().describe('Salesforce API version (e.g., "v60.0"). Defaults to v60.0.'),
});

const ErrorDetailSchema = z.object({
  statusCode: z.string(),
  fields: z.array(z.string()).optional(),
  message: z.string(),
});

export const upsertRecordOutputSchema = z.object({
  id: z.string().optional().describe('The ID of the created or updated record.'),
  success: z.boolean().describe('Whether the operation was successful.'),
  created: z.boolean().optional().describe('True if the record was created, false if updated.'),
  errors: z.array(ErrorDetailSchema).optional().describe('Error details if the operation failed.'),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const upsertRecordInputSchemaChecked = upsertRecordInputSchema.extend({
  api_version: upsertRecordInputSchema.shape['api_version']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'api_version must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(upsertRecordInputSchema.shape['api_version'].description ?? ''),
});

export function upsertRecordTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_upsert_record',
    description: 'Create or update a Salesforce record using an external ID field.',
    inputSchema: upsertRecordInputSchemaChecked,
    outputSchema: upsertRecordOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof upsertRecordOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const apiVersion = encodeURIComponent(input.api_version || 'v60.0');
      const sObject = encodeURIComponent(input.sObject);
      const externalIdField = encodeURIComponent(input.external_id_field);
      const externalId = encodeURIComponent(input.external_id);

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_upsert.htm
      const response = await platformProxy.patch({
        endpoint: `/services/data/${apiVersion}/sobjects/${sObject}/${externalIdField}/${externalId}`,
        data: input.record_data,
        retries: 3,
      });

      if (response.status >= 400) {
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: 'Salesforce API returned an error',
          status: response.status,
          data: response.data,
        });
      }

      const data = response.data ?? {};
      return {
        success: true,
        ...(data.id && { id: data.id }),
        ...(data.created !== undefined && { created: data.created }),
      };
    },
  });
}
