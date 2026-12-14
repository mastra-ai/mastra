// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const moveInventoryQuantitiesInputSchema = z.object({
  quantity: z.number().int().describe('Quantity to move. Example: 5'),
  fromLocationId: z.string().describe('Source location ID. Example: gid://shopify/Location/123456789'),
  toLocationId: z.string().describe('Destination location ID. Example: gid://shopify/Location/987654321'),
  inventoryItemId: z.string().describe('Inventory item ID. Example: gid://shopify/InventoryItem/30322695'),
  reason: z.string().optional().describe('Reason for the move. Defaults to "relocation"'),
  referenceDocumentUri: z.string().optional().describe('Reference document URI. Defaults to a generated URI'),
  quantityName: z.string().optional().describe('Quantity name to move. Defaults to "available"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).nullish(),
  message: z.string(),
  code: z.string().nullish(),
});

const InventoryAdjustmentChangeSchema = z.object({
  name: z.string(),
  delta: z.number(),
});

const InventoryAdjustmentGroupSchema = z.object({
  createdAt: z.string().nullish(),
  reason: z.string().nullish(),
  referenceDocumentUri: z.string().nullish(),
  changes: z.array(InventoryAdjustmentChangeSchema).nullish(),
});

export const moveInventoryQuantitiesOutputSchema = z.object({
  userErrors: z.array(UserErrorSchema),
  inventoryAdjustmentGroup: InventoryAdjustmentGroupSchema.nullish(),
});

export function moveInventoryQuantitiesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_move_inventory_quantities',
    description: 'Move inventory quantities between Shopify locations.',
    inputSchema: moveInventoryQuantitiesInputSchema,
    outputSchema: moveInventoryQuantitiesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof moveInventoryQuantitiesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const quantityName = input.quantityName ?? 'available';
      const reason = input.reason ?? 'other';
      const referenceDocumentUri = input.referenceDocumentUri ?? `gid://nango/move-inventory-quantities/${Date.now()}`;

      const variables = {
        input: {
          reason,
          referenceDocumentUri,
          changes: [
            {
              quantity: input.quantity,
              inventoryItemId: input.inventoryItemId,
              from: {
                locationId: input.fromLocationId,
                name: quantityName,
              },
              to: {
                locationId: input.toLocationId,
                name: quantityName,
              },
            },
          ],
        },
      };

      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/inventoryMoveQuantities
        endpoint: 'admin/api/2026-01/graphql.json',
        data: {
          query:
            'mutation inventoryMoveQuantities($input: InventoryMoveQuantitiesInput!) { inventoryMoveQuantities(input: $input) { userErrors { field message code } inventoryAdjustmentGroup { createdAt reason referenceDocumentUri changes { name delta } } } }',
          variables,
        },
        retries: 10,
      };

      const response = await platformProxy.post(config);

      const GraphQLResponseSchema = z.object({
        data: z
          .object({
            inventoryMoveQuantities: z.object({
              userErrors: z.array(UserErrorSchema),
              inventoryAdjustmentGroup: InventoryAdjustmentGroupSchema.nullish(),
            }),
          })
          .nullish(),
        errors: z.array(z.unknown()).optional(),
      });

      const parsed = GraphQLResponseSchema.parse(response.data);

      if (parsed.errors && parsed.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL error occurred',
          errors: parsed.errors,
        });
      }

      if (!parsed.data) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Missing data in GraphQL response',
        });
      }

      return {
        userErrors: parsed.data.inventoryMoveQuantities.userErrors,
        inventoryAdjustmentGroup: parsed.data.inventoryMoveQuantities.inventoryAdjustmentGroup ?? null,
      };
    },
  });
}
