// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const createRecordInputSchema = z.object({
  sObject: z.string(),
  version: z.string().optional(),
  record: z.record(z.string(), z.unknown()),
});

const CreateRecordResponseSchema = z.object({
  id: z.string(),
  success: z.boolean(),
  errors: z.array(z.unknown()),
});

export const createRecordOutputSchema = z.object({
  id: z.string(),
  success: z.boolean(),
  errors: z.array(z.unknown()),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const createRecordInputSchemaChecked = createRecordInputSchema.extend({
  version: createRecordInputSchema.shape['version']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'version must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(createRecordInputSchema.shape['version'].description ?? ''),
});

export function createRecordTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_create_record',
    description: 'Create a Salesforce sObject record for a specified object type.',
    inputSchema: createRecordInputSchemaChecked,
    outputSchema: createRecordOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createRecordOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const apiVersion = input.version || 'v59.0';

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_basic_info_post.htm
      const response = await platformProxy.post({
        endpoint: `/services/data/${encodeURIComponent(apiVersion)}/sobjects/${encodeURIComponent(input.sObject)}/`,
        data: input.record,
        retries: 1,
      });

      const parsed = CreateRecordResponseSchema.safeParse(response.data);

      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Invalid response from Salesforce API',
          details: parsed.error.issues,
        });
      }

      const result = parsed.data;

      if (!result.success) {
        throw new platformProxy.ActionError({
          type: 'create_failed',
          message: 'Failed to create record',
          errors: result.errors,
        });
      }

      return {
        id: result.id,
        success: result.success,
        errors: result.errors,
      };
    },
  });
}
