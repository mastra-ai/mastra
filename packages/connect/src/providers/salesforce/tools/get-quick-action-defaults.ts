// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getQuickActionDefaultsInputSchema = z.object({
  quickActionName: z.string().describe('The API name of the quick action. Example: "Account.New_Account"'),
  contextId: z
    .string()
    .optional()
    .describe(
      'The ID of the context record to get default values for. If provided, defaults are computed based on this record. Example: "001xx000003DGSXAA4"',
    ),
  apiVersion: z.string().optional().describe('Salesforce API version. Defaults to "v59.0". Example: "v60.0"'),
});

const QuickActionDefaultsSchema = z.record(z.string(), z.unknown());

export const getQuickActionDefaultsOutputSchema = z.object({
  defaultValues: z.record(z.string(), z.unknown()).optional(),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const getQuickActionDefaultsInputSchemaChecked = getQuickActionDefaultsInputSchema.extend({
  apiVersion: getQuickActionDefaultsInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(getQuickActionDefaultsInputSchema.shape['apiVersion'].description ?? ''),
});

export function getQuickActionDefaultsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_get_quick_action_defaults',
    description: 'Retrieve default field values for a quick action',
    inputSchema: getQuickActionDefaultsInputSchemaChecked,
    outputSchema: getQuickActionDefaultsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getQuickActionDefaultsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const apiVersion = input.apiVersion || 'v59.0';
      const encodedQuickActionName = encodeURIComponent(input.quickActionName);

      let endpoint: string;
      if (input.contextId) {
        const encodedContextId = encodeURIComponent(input.contextId);
        endpoint = `/services/data/${apiVersion}/quickActions/${encodedQuickActionName}/defaultValues/${encodedContextId}`;
      } else {
        endpoint = `/services/data/${apiVersion}/quickActions/${encodedQuickActionName}/defaultValues`;
      }

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_quickActions.htm
      const response = await platformProxy.get({
        endpoint: endpoint,
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Quick action defaults not found',
          quickActionName: input.quickActionName,
        });
      }

      const defaults = QuickActionDefaultsSchema.parse(response.data);

      return {
        ...(Object.keys(defaults).length > 0 && { defaultValues: defaults }),
      };
    },
  });
}
