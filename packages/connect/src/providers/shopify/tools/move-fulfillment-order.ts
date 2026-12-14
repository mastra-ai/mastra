// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const moveFulfillmentOrderInputSchema = z.object({
  fulfillmentOrderId: z
    .string()
    .describe('The ID of the fulfillment order to be moved. Example: "gid://shopify/FulfillmentOrder/940656279"'),
  newLocationId: z
    .string()
    .describe(
      'The ID of the location where the fulfillment order will be moved. Example: "gid://shopify/Location/346779380"',
    ),
});

const LocationSchema = z.object({
  name: z.string().optional(),
});

const FulfillmentOrderSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  requestStatus: z.string().optional(),
  assignedLocation: LocationSchema.optional(),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string().optional(),
});

export const moveFulfillmentOrderOutputSchema = z.object({
  originalFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
  movedFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
  remainingFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
  userErrors: z.array(UserErrorSchema).optional(),
});

export function moveFulfillmentOrderTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_move_fulfillment_order',
    description: 'Move a Shopify fulfillment order to a different location.',
    inputSchema: moveFulfillmentOrderInputSchema,
    outputSchema: moveFulfillmentOrderOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof moveFulfillmentOrderOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation fulfillmentOrderMove($id: ID!, $newLocationId: ID!) {
                fulfillmentOrderMove(id: $id, newLocationId: $newLocationId) {
                    originalFulfillmentOrder {
                        id
                        status
                        requestStatus
                        assignedLocation {
                            name
                        }
                    }
                    movedFulfillmentOrder {
                        id
                        status
                        requestStatus
                        assignedLocation {
                            name
                        }
                    }
                    remainingFulfillmentOrder {
                        id
                        status
                        requestStatus
                        assignedLocation {
                            name
                        }
                    }
                    userErrors {
                        field
                        message
                    }
                }
            }
        `;

      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-04/mutations/fulfillmentOrderMove
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query,
          variables: {
            id: input.fulfillmentOrderId,
            newLocationId: input.newLocationId,
          },
        },
        retries: 3,
      });

      const body = z
        .object({
          data: z.record(z.string(), z.unknown()).nullable().optional(),
          errors: z.unknown().array().optional(),
        })
        .parse(response.data);

      if (body.errors && body.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL error occurred while moving fulfillment order',
          errors: body.errors,
        });
      }

      const payload = z
        .object({
          fulfillmentOrderMove: z.object({
            originalFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
            movedFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
            remainingFulfillmentOrder: FulfillmentOrderSchema.nullable().optional(),
            userErrors: z.array(UserErrorSchema).optional(),
          }),
        })
        .parse(body.data);

      const result = payload.fulfillmentOrderMove;

      return {
        originalFulfillmentOrder: result.originalFulfillmentOrder,
        movedFulfillmentOrder: result.movedFulfillmentOrder,
        remainingFulfillmentOrder: result.remainingFulfillmentOrder,
        userErrors: result.userErrors,
      };
    },
  });
}
