// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getRecordByExternalIdInputSchema = z.object({
  version: z
    .string()
    .optional()
    .describe('API version. Example: "v60.0". If omitted, defaults to the connection\'s configured version.'),
  sobject: z.string().describe('sObject API name. Example: "Account", "Contact", "CustomObject__c".'),
  external_id_field: z.string().describe('External ID field name. Example: "External_ID__c", "Custom_External_Id__c".'),
  external_id: z.string().describe('External ID value to retrieve. Example: "EXT-12345".'),
  fields: z
    .array(z.string())
    .optional()
    .describe(
      'Fields to return in the response. If omitted, all fields are returned. Example: ["Id", "Name", "CreatedDate"]',
    ),
});

export const getRecordByExternalIdOutputSchema = z
  .object({
    id: z.string().describe('Salesforce record ID (18-character).'),
    attributes: z
      .object({
        type: z.string(),
        url: z.string(),
      })
      .optional(),
  })
  .passthrough()
  .describe('Record fields including Id and attributes');

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const getRecordByExternalIdInputSchemaChecked = getRecordByExternalIdInputSchema.extend({
  version: getRecordByExternalIdInputSchema.shape['version']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'version must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(getRecordByExternalIdInputSchema.shape['version'].description ?? ''),
});

export function getRecordByExternalIdTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_get_record_by_external_id',
    description: 'Retrieve a record by external ID field and value.',
    inputSchema: getRecordByExternalIdInputSchemaChecked,
    outputSchema: getRecordByExternalIdOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getRecordByExternalIdOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const encodedVersion = encodeURIComponent(input.version || 'v60.0');
      const encodedSobject = encodeURIComponent(input.sobject);
      const encodedExternalIdField = encodeURIComponent(input.external_id_field);
      const encodedExternalId = encodeURIComponent(input.external_id);

      const endpoint = `/services/data/${encodedVersion}/sobjects/${encodedSobject}/${encodedExternalIdField}/${encodedExternalId}`;

      const params: Record<string, string | string[]> = {};
      if (input.fields && input.fields.length > 0) {
        params['fields'] = input.fields.join(',');
      }

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_upsert_get.htm
      const response = await platformProxy.get({
        endpoint: endpoint,
        params: params,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Record not found',
          sobject: input.sobject,
          external_id_field: input.external_id_field,
          external_id: input.external_id,
        });
      }

      if (typeof response.data !== 'object' || response.data === null) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Response data is not an object',
        });
      }

      const record = response.data;

      const id = record['Id'];
      if (!id || typeof id !== 'string') {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Response missing required Id field',
        });
      }

      return {
        id: id,
        ...record,
      };
    },
  });
}
