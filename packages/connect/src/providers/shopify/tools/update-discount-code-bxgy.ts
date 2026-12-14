// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const BxgyCodeDiscountInputSchema = z
  .object({})
  .passthrough()
  .describe('The input data used to update the BXGY code discount. Mirrors Shopify DiscountCodeBxgyInput.');

export const updateDiscountCodeBxgyInputSchema = z.object({
  id: z.string().describe('The ID of the BXGY code discount to update. Example: "gid://shopify/DiscountCodeNode/123"'),
  bxgyCodeDiscount: BxgyCodeDiscountInputSchema,
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  code: z.string().optional(),
  message: z.string(),
  extraInfo: z.string().optional(),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      discountCodeBxgyUpdate: z
        .object({
          codeDiscountNode: z.object({}).passthrough().optional(),
          userErrors: z.array(UserErrorSchema).optional(),
        })
        .optional(),
    })
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export const updateDiscountCodeBxgyOutputSchema = z.object({
  codeDiscountNode: z.object({}).passthrough().optional(),
  userErrors: z.array(UserErrorSchema),
});

export function updateDiscountCodeBxgyTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_update_discount_code_bxgy',
    description: 'Update a buy X get Y code discount in Shopify.',
    inputSchema: updateDiscountCodeBxgyInputSchema,
    outputSchema: updateDiscountCodeBxgyOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateDiscountCodeBxgyOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/discountCodeBxgyUpdate
      const response = await platformProxy.post({
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation discountCodeBxgyUpdate($id: ID!, $bxgyCodeDiscount: DiscountCodeBxgyInput!) {
                        discountCodeBxgyUpdate(id: $id, bxgyCodeDiscount: $bxgyCodeDiscount) {
                            codeDiscountNode {
                                id
                                codeDiscount {
                                    ... on DiscountCodeBxgy {
                                        title
                                        status
                                        startsAt
                                        endsAt
                                        summary
                                        tags
                                        usageLimit
                                        usesPerOrderLimit
                                        appliesOncePerCustomer
                                        createdAt
                                        updatedAt
                                        customerBuys {
                                            value {
                                                ... on DiscountQuantity {
                                                    quantity
                                                }
                                            }
                                            items {
                                                ... on DiscountProducts {
                                                    products(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                    productVariants(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                }
                                                ... on DiscountCollections {
                                                    collections(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                }
                                                ... on AllDiscountItems {
                                                    allItems
                                                }
                                            }
                                        }
                                        customerGets {
                                            value {
                                                ... on DiscountOnQuantity {
                                                    effect {
                                                        ... on DiscountPercentage {
                                                            percentage
                                                        }
                                                        ... on DiscountAmount {
                                                            amount {
                                                                amount
                                                                currencyCode
                                                            }
                                                        }
                                                    }
                                                    quantity {
                                                        quantity
                                                    }
                                                }
                                            }
                                            items {
                                                ... on DiscountProducts {
                                                    products(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                    productVariants(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                }
                                                ... on DiscountCollections {
                                                    collections(first: 5) {
                                                        nodes {
                                                            id
                                                        }
                                                    }
                                                }
                                                ... on AllDiscountItems {
                                                    allItems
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
                                extraInfo
                            }
                        }
                    }
                `,
          variables: {
            id: input.id,
            bxgyCodeDiscount: input.bxgyCodeDiscount,
          },
        },
        retries: 3,
      });

      const parsed = GraphQLResponseSchema.safeParse(response.data);

      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'parse_error',
          message: 'Failed to parse Shopify GraphQL response.',
          details: parsed.error.message,
        });
      }

      const body = parsed.data;

      if (body.errors && body.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: body.errors[0]?.message ?? 'Unknown GraphQL error',
        });
      }

      const result = body.data?.discountCodeBxgyUpdate;

      if (!result) {
        throw new platformProxy.ActionError({
          type: 'missing_result',
          message: 'No result returned from Shopify.',
        });
      }

      const userErrors = result.userErrors || [];

      return {
        ...(result.codeDiscountNode !== undefined && { codeDiscountNode: result.codeDiscountNode }),
        userErrors,
      };
    },
  });
}
