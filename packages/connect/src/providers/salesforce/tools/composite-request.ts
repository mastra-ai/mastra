// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const SubrequestSchema = z.object({
  method: z.string(),
  url: z.string(),
  body: z.record(z.string(), z.unknown()).optional(),
  referenceId: z.string(),
});

export const compositeRequestInputSchema = z.object({
  apiVersion: z.string().optional(),
  allOrNone: z.boolean().optional(),
  subrequests: z.array(SubrequestSchema).min(1).max(25),
});

const CompositeResultSchema = z.object({
  body: z.unknown().optional(),
  httpStatusCode: z.number(),
  referenceId: z.string(),
});

export const compositeRequestOutputSchema = z.object({
  compositeResponse: z.array(CompositeResultSchema),
});

const ProviderCompositeResponseSchema = z.object({
  compositeResponse: z.array(
    z.object({
      body: z.unknown().optional(),
      httpHeaders: z.record(z.string(), z.string()).optional(),
      httpStatusCode: z.number(),
      referenceId: z.string(),
    }),
  ),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const compositeRequestInputSchemaChecked = compositeRequestInputSchema.extend({
  apiVersion: compositeRequestInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(compositeRequestInputSchema.shape['apiVersion'].description ?? ''),
});

export function compositeRequestTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_composite_request',
    description: 'Execute multiple Salesforce REST subrequests in one composite call.',
    inputSchema: compositeRequestInputSchemaChecked,
    outputSchema: compositeRequestOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof compositeRequestOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const version = encodeURIComponent(input.apiVersion || 'v59.0');

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite.htm
      const response = await platformProxy.post({
        endpoint: `/services/data/${version}/composite`,
        data: {
          allOrNone: input.allOrNone || false,
          compositeRequest: input.subrequests.map(sub => ({
            method: sub.method,
            url: sub.url,
            body: sub.body,
            referenceId: sub.referenceId,
          })),
        },
        retries: 3,
      });

      const providerData = ProviderCompositeResponseSchema.parse(response.data);

      return {
        compositeResponse: providerData.compositeResponse.map(result => ({
          body: result.body,
          httpStatusCode: result.httpStatusCode,
          referenceId: result.referenceId,
        })),
      };
    },
  });
}
