// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const createAutomaticDiscountInputSchema = z
  .object({
    title: z.string(),
    startsAt: z.string(),
    customerGets: z.record(z.string(), z.unknown()),
    endsAt: z.string().optional(),
    combinesWith: z.record(z.string(), z.unknown()).optional(),
    minimumRequirement: z.record(z.string(), z.unknown()).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    recurringCycleLimit: z.number().optional(),
    usageLimit: z.number().optional(),
    appliesOncePerCustomer: z.boolean().optional(),
    customerSelection: z.record(z.string(), z.unknown()).optional(),
    tags: z.array(z.string()).optional(),
  })
  .passthrough();

export const createAutomaticDiscountOutputSchema = z
  .object({
    id: z.string(),
    automaticDiscount: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  code: z.string().optional(),
  message: z.string(),
});

const MutationResponseSchema = z.object({
  data: z
    .object({
      discountAutomaticBasicCreate: z
        .object({
          automaticDiscountNode: z.record(z.string(), z.unknown()).nullish(),
          userErrors: z.array(UserErrorSchema),
        })
        .optional(),
    })
    .optional(),
});

export function createAutomaticDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_automatic_discount',
    description: 'Create an automatic basic Shopify discount.',
    inputSchema: createAutomaticDiscountInputSchema,
    outputSchema: createAutomaticDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createAutomaticDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            mutation discountAutomaticBasicCreate($automaticBasicDiscount: DiscountAutomaticBasicInput!) {
                discountAutomaticBasicCreate(automaticBasicDiscount: $automaticBasicDiscount) {
                    automaticDiscountNode {
                        id
                        automaticDiscount {
                            ... on DiscountAutomaticBasic {
                                title
                                startsAt
                                endsAt
                                combinesWith {
                                    productDiscounts
                                    shippingDiscounts
                                    orderDiscounts
                                }
                                minimumRequirement {
                                    ... on DiscountMinimumSubtotal {
                                        greaterThanOrEqualToSubtotal {
                                            amount
                                            currencyCode
                                        }
                                    }
                                    ... on DiscountMinimumQuantity {
                                        greaterThanOrEqualToQuantity
                                    }
                                }
                                customerGets {
                                    value {
                                        ... on DiscountAmount {
                                            amount {
                                                amount
                                                currencyCode
                                            }
                                            appliesOnEachItem
                                        }
                                        ... on DiscountPercentage {
                                            percentage
                                        }
                                    }
                                    items {
                                        ... on AllDiscountItems {
                                            allItems
                                        }
                                        ... on DiscountCollections {
                                            collections {
                                                nodes {
                                                    id
                                                }
                                            }
                                        }
                                        ... on DiscountProducts {
                                            products {
                                                nodes {
                                                    id
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    userErrors {
                        field
                        code
                        message
                    }
                }
            }
        `;

      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/discountAutomaticBasicCreate
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query,
          variables: {
            automaticBasicDiscount: input,
          },
        },
        retries: 0,
      });

      const parsedResponse = MutationResponseSchema.parse(response.data);
      const mutationResult = parsedResponse.data?.discountAutomaticBasicCreate;

      if (!mutationResult) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected response structure from Shopify',
        });
      }

      const userErrors = mutationResult.userErrors;
      if (userErrors.length > 0) {
        const firstError = userErrors[0];
        if (firstError) {
          throw new platformProxy.ActionError({
            type: 'validation_error',
            message: firstError.message,
            errors: userErrors,
          });
        }
      }

      const node = mutationResult.automaticDiscountNode;
      if (!node) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Discount node not returned from Shopify',
        });
      }

      const providerNode = createAutomaticDiscountOutputSchema.parse(node);
      return providerNode;
    },
  });
}
