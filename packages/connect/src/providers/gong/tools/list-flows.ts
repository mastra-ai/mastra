// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listFlowsInputSchema = z.object({
  flowOwnerEmail: z.string().describe('Email address of the user who owns the flows. Example: "api@nango.dev"'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const FlowSchema = z
  .object({
    id: z.string(),
    name: z.string().nullish(),
    status: z.string().nullish(),
    createdAt: z.string().nullish(),
    updatedAt: z.string().nullish(),
  })
  .passthrough();

export const listFlowsOutputSchema = z.object({
  flows: z.array(FlowSchema).nullable(),
  nextCursor: z.string().nullish(),
});

export function listFlowsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_flows',
    description: 'List Gong Engage flows owned by a specific user.',
    inputSchema: listFlowsInputSchema,
    outputSchema: listFlowsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listFlowsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/what-the-gong-api-provides
      const response = await platformProxy.get({
        endpoint: '/v2/flows',
        params: {
          flowOwnerEmail: input.flowOwnerEmail,
          ...(input.cursor !== undefined && { cursor: input.cursor }),
        },
        retries: 3,
      });

      const providerResponse = z
        .object({
          flows: z.array(z.unknown()).optional(),
          cursor: z.string().optional(),
          records: z.object({ cursor: z.string().optional() }).optional(),
        })
        .passthrough()
        .parse(response.data);

      const typedFlows = (providerResponse.flows || []).map(record => FlowSchema.parse(record));

      const nextCursor = providerResponse.cursor ?? providerResponse.records?.cursor;
      return {
        flows: typedFlows,
        ...(nextCursor != null && { nextCursor }),
      };
    },
  });
}
