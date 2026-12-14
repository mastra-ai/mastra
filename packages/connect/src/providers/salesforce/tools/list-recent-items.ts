// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listRecentItemsInputSchema = z.object({
  limit: z.number().optional().describe('Maximum number of records to return. Default varies by API version.'),
});

const ProviderRecentItemSchema = z
  .object({
    Id: z.string(),
    Name: z.string().optional(),
    attributes: z
      .object({
        type: z.string(),
        url: z.string(),
      })
      .optional(),
  })
  .passthrough();

const OutputSchema = z.object({
  id: z.string().describe('Record ID'),
  name: z.string().optional().describe('Record name'),
  type: z.string().optional().describe('SObject type (e.g., Account, Contact)'),
  url: z.string().optional().describe('URL to the record'),
});

export const listRecentItemsOutputSchema = z.object({
  items: z.array(OutputSchema),
  count: z.number().describe('Number of items returned'),
});

export function listRecentItemsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_list_recent_items',
    description: 'List recently viewed records visible to the authenticated user',
    inputSchema: listRecentItemsInputSchema,
    outputSchema: listRecentItemsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listRecentItemsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_recent.htm
      const response = await platformProxy.get({
        endpoint: '/services/data/v60.0/recent',
        params: {
          ...(input.limit !== undefined && { limit: String(input.limit) }),
        },
        retries: 3,
      });

      const providerItems = z.array(ProviderRecentItemSchema).parse(response.data);

      const items = providerItems.map(item => {
        const type = item.attributes?.type;
        const url = item.attributes?.url;

        return {
          id: item.Id,
          ...(item.Name !== undefined && { name: item.Name }),
          ...(type !== undefined && { type }),
          ...(url !== undefined && { url }),
        };
      });

      return {
        items,
        count: items.length,
      };
    },
  });
}
