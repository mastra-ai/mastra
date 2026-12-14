// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const CompositeSubrequestSchema = z.object({
  method: z.union([z.literal('DELETE'), z.literal('GET'), z.literal('PATCH'), z.literal('POST')]),
  url: z.string(),
  referenceId: z.string(),
  body: z.object({}).catchall(z.unknown()).optional(),
});

const GraphSchema = z.object({
  graphId: z.string(),
  compositeRequest: z.array(CompositeSubrequestSchema),
});

export const compositeGraphRequestInputSchema = z.object({
  graphs: z.array(GraphSchema),
  apiVersion: z.string().optional(),
});

const CompositeSubresponseSchema = z.object({
  body: z.unknown(),
  httpHeaders: z.object({}).catchall(z.unknown()).optional(),
  httpStatusCode: z.number(),
  referenceId: z.string(),
});

const GraphResponseSchema = z.object({
  graphId: z.string(),
  graphResponse: z.object({
    compositeResponse: z.array(CompositeSubresponseSchema),
  }),
  isSuccessful: z.boolean(),
});

export const compositeGraphRequestOutputSchema = z.object({
  graphs: z.array(GraphResponseSchema),
});

/** Values the tool follows as a raw endpoint are pinned to the endpoint it lists. */
export const compositeGraphRequestInputSchemaChecked = compositeGraphRequestInputSchema.extend({
  apiVersion: compositeGraphRequestInputSchema.shape['apiVersion']
    .unwrap()
    .regex(/^v\d{2,3}\.\d$/, 'apiVersion must be a Salesforce REST API version like "v63.0"')
    .optional()
    .describe(compositeGraphRequestInputSchema.shape['apiVersion'].description ?? ''),
});

export function compositeGraphRequestTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_composite_graph_request',
    description:
      'Execute a dependent graph of subrequests in one composite graph call. Supports up to 500 subrequests across multiple graphs with automatic rollback on failure.',
    inputSchema: compositeGraphRequestInputSchemaChecked,
    outputSchema: compositeGraphRequestOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof compositeGraphRequestOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const apiVersion = input.apiVersion || 'v66.0';

      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_composite_graph.htm
      const response = await platformProxy.post({
        endpoint: `/services/data/${encodeURIComponent(apiVersion)}/composite/graph`,
        data: {
          graphs: input.graphs,
        },
        retries: 3,
      });

      const parsed = compositeGraphRequestOutputSchema.safeParse(response.data);
      if (!parsed.success) {
        await platformProxy.log('Response validation failed', { error: parsed.error, data: response.data });
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Invalid response format from Salesforce Composite Graph API',
        });
      }

      return parsed.data;
    },
  });
}
