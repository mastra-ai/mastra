// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listCallOutcomesInputSchema = z.object({
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const ProviderCallOutcomeSchema = z
  .object({
    id: z.string().optional(),
    category: z.string().nullish(),
    name: z.string().nullish(),
    callOutcome: z.string().nullish(),
    displayOrder: z.number().nullish(),
    connectStatus: z.string().nullish(),
    sentiment: z.string().nullish(),
    todoAction: z.string().nullish(),
    automation: z.string().nullish(),
  })
  .passthrough();

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  outcomes: z.array(ProviderCallOutcomeSchema).nullish(),
  cursor: z.string().nullish(),
});

const CallOutcomeItemSchema = z
  .object({
    id: z.string().optional(),
    category: z.string().nullish(),
    name: z.string().nullish(),
    callOutcome: z.string().nullish(),
    displayOrder: z.number().nullish(),
    connectStatus: z.string().nullish(),
    sentiment: z.string().nullish(),
    todoAction: z.string().nullish(),
    automation: z.string().nullish(),
  })
  .passthrough();

export const listCallOutcomesOutputSchema = z.object({
  items: z.array(CallOutcomeItemSchema).nullable(),
  nextCursor: z.string().nullish(),
});

export function listCallOutcomesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_call_outcomes',
    description: 'List all configured call outcomes in Gong.',
    inputSchema: listCallOutcomesInputSchema,
    outputSchema: listCallOutcomesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listCallOutcomesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/apidocs/list-call-outcomes-v2call-outcomes-1
      const response = await platformProxy.get({
        endpoint: '/v2/call-outcomes',
        params: {
          ...(input.cursor !== undefined && { cursor: input.cursor }),
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      const items = providerResponse.outcomes ?? [];

      return {
        items: items,
        ...(providerResponse.cursor !== undefined && { nextCursor: providerResponse.cursor }),
      };
    },
  });
}
