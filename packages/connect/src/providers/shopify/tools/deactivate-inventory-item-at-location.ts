// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deactivateInventoryItemAtLocationInputSchema = z.object({
  inventory_level_id: z
    .string()
    .describe(
      'The GID of the inventory level to deactivate. Example: "gid://shopify/InventoryLevel/123456789?inventory_item_id=987654321"',
    ),
});

const UserErrorSchema = z.object({
  message: z.string(),
});

export const deactivateInventoryItemAtLocationOutputSchema = z.object({
  deactivated: z.boolean(),
  user_errors: z.array(UserErrorSchema).optional(),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    inventoryDeactivate: z.object({
      userErrors: z.array(
        z.object({
          message: z.string(),
        }),
      ),
    }),
  }),
});

export function deactivateInventoryItemAtLocationTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_deactivate_inventory_item_at_location',
    description: 'Deactivate tracking for a Shopify inventory item at a location.',
    inputSchema: deactivateInventoryItemAtLocationInputSchema,
    outputSchema: deactivateInventoryItemAtLocationOutputSchema,
    execute: async (
      input,
      { requestContext },
    ): Promise<z.infer<typeof deactivateInventoryItemAtLocationOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/inventoryDeactivate
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation inventoryDeactivate($inventoryLevelId: ID!) {
                        inventoryDeactivate(inventoryLevelId: $inventoryLevelId) {
                            userErrors {
                                message
                            }
                        }
                    }
                `,
          variables: {
            inventoryLevelId: input.inventory_level_id,
          },
        },
        retries: 1,
      });

      const payload = ProviderResponseSchema.parse(response.data);
      const userErrors = payload.data.inventoryDeactivate.userErrors;

      return {
        deactivated: userErrors.length === 0,
        ...(userErrors.length > 0 && { user_errors: userErrors }),
      };
    },
  });
}
