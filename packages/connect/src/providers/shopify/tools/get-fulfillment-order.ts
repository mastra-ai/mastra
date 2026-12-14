// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getFulfillmentOrderInputSchema = z.object({
  id: z.string().describe('The GraphQL ID of the fulfillment order. Example: "gid://shopify/FulfillmentOrder/123"'),
});

const ProviderLocationSchema = z.object({
  id: z.string(),
  name: z.string(),
});

const ProviderAssignedLocationSchema = z.object({
  name: z.string(),
  location: ProviderLocationSchema.nullable().optional(),
});

const ProviderDeliveryMethodSchema = z.object({
  methodType: z.string(),
  serviceCode: z.string().nullable().optional(),
});

const ProviderLineItemSchema = z.object({
  id: z.string(),
  totalQuantity: z.number().int(),
  remainingQuantity: z.number().int(),
  lineItem: z
    .object({
      id: z.string(),
      title: z.string(),
    })
    .nullable()
    .optional(),
});

const ProviderFulfillmentOrderSchema = z.object({
  id: z.string(),
  status: z.string(),
  requestStatus: z.string(),
  assignedLocation: ProviderAssignedLocationSchema,
  deliveryMethod: ProviderDeliveryMethodSchema.nullable().optional(),
  lineItems: z.object({
    edges: z.array(z.object({ node: ProviderLineItemSchema })),
  }),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      fulfillmentOrder: ProviderFulfillmentOrderSchema.nullable().optional(),
    })
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

export const getFulfillmentOrderOutputSchema = z.object({
  id: z.string(),
  status: z.string(),
  requestStatus: z.string(),
  assignedLocation: z
    .object({
      name: z.string().optional(),
      location: z
        .object({
          id: z.string(),
          name: z.string(),
        })
        .optional(),
    })
    .optional(),
  deliveryMethod: z
    .object({
      methodType: z.string().optional(),
      serviceCode: z.string().optional(),
    })
    .optional(),
  lineItems: z
    .array(
      z.object({
        id: z.string(),
        totalQuantity: z.number().int(),
        remainingQuantity: z.number().int(),
        lineItem: z
          .object({
            id: z.string(),
            title: z.string(),
          })
          .optional(),
      }),
    )
    .optional(),
});

export function getFulfillmentOrderTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_fulfillment_order',
    description: 'Retrieve a Shopify fulfillment order by GraphQL ID.',
    inputSchema: getFulfillmentOrderInputSchema,
    outputSchema: getFulfillmentOrderOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getFulfillmentOrderOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-01/queries/fulfillmentOrder
        endpoint: '/admin/api/2025-01/graphql.json',
        data: {
          query: `
                    query GetFulfillmentOrder($id: ID!) {
                        fulfillmentOrder(id: $id) {
                            id
                            status
                            requestStatus
                            assignedLocation {
                                name
                                location {
                                    id
                                    name
                                }
                            }
                            deliveryMethod {
                                methodType
                                serviceCode
                            }
                            lineItems(first: 250) {
                                edges {
                                    node {
                                        id
                                        totalQuantity
                                        remainingQuantity
                                        lineItem {
                                            id
                                            title
                                        }
                                    }
                                }
                            }
                        }
                    }
                `,
          variables: {
            id: input.id,
          },
        },
        retries: 3,
      });

      const parsed = GraphQLResponseSchema.parse(response.data);

      if (parsed.errors && parsed.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: parsed.errors.map(error => error.message).join(', '),
          id: input.id,
        });
      }

      const fulfillmentOrder = parsed.data?.fulfillmentOrder;
      if (!fulfillmentOrder) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Fulfillment order not found',
          id: input.id,
        });
      }

      return {
        id: fulfillmentOrder.id,
        status: fulfillmentOrder.status,
        requestStatus: fulfillmentOrder.requestStatus,
        assignedLocation: {
          name: fulfillmentOrder.assignedLocation.name,
          ...(fulfillmentOrder.assignedLocation.location != null && {
            location: {
              id: fulfillmentOrder.assignedLocation.location.id,
              name: fulfillmentOrder.assignedLocation.location.name,
            },
          }),
        },
        ...(fulfillmentOrder.deliveryMethod != null && {
          deliveryMethod: {
            methodType: fulfillmentOrder.deliveryMethod.methodType,
            ...(fulfillmentOrder.deliveryMethod.serviceCode != null && {
              serviceCode: fulfillmentOrder.deliveryMethod.serviceCode,
            }),
          },
        }),
        lineItems: fulfillmentOrder.lineItems.edges.map(({ node: item }) => ({
          id: item.id,
          totalQuantity: item.totalQuantity,
          remainingQuantity: item.remainingQuantity,
          ...(item.lineItem != null && {
            lineItem: {
              id: item.lineItem.id,
              title: item.lineItem.title,
            },
          }),
        })),
      };
    },
  });
}
