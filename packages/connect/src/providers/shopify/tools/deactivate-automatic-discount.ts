// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deactivateAutomaticDiscountInputSchema = z.object({
  discountNodeId: z
    .string()
    .describe('The ID of the automatic discount to deactivate. Example: "gid://shopify/DiscountAutomaticNode/123"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

export const deactivateAutomaticDiscountOutputSchema = z.object({
  status: z.string().optional(),
  startsAt: z.string().nullable().optional(),
  endsAt: z.string().nullable().optional(),
  userErrors: z.array(UserErrorSchema).optional(),
});

const GraphQLResponseSchema = z.object({
  data: z
    .object({
      discountAutomaticDeactivate: z
        .object({
          automaticDiscountNode: z
            .object({
              automaticDiscount: z
                .object({
                  status: z.string().optional(),
                  startsAt: z.string().nullable().optional(),
                  endsAt: z.string().nullable().optional(),
                })
                .optional(),
            })
            .optional(),
          userErrors: z.array(UserErrorSchema).optional(),
        })
        .optional(),
    })
    .optional(),
});

export function deactivateAutomaticDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_deactivate_automatic_discount',
    description: 'Deactivate an automatic Shopify discount.',
    inputSchema: deactivateAutomaticDiscountInputSchema,
    outputSchema: deactivateAutomaticDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deactivateAutomaticDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/discountAutomaticDeactivate
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation discountAutomaticDeactivate($id: ID!) {
                        discountAutomaticDeactivate(id: $id) {
                            automaticDiscountNode {
                                automaticDiscount {
                                    ... on DiscountAutomaticBasic {
                                        status
                                        startsAt
                                        endsAt
                                    }
                                    ... on DiscountAutomaticBxgy {
                                        status
                                        startsAt
                                        endsAt
                                    }
                                    ... on DiscountAutomaticFreeShipping {
                                        status
                                        startsAt
                                        endsAt
                                    }
                                }
                            }
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            id: input.discountNodeId,
          },
        },
        retries: 3,
      });

      const parsed = GraphQLResponseSchema.parse(response.data);
      const result = parsed.data?.discountAutomaticDeactivate;

      if (!result) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'Unexpected response from Shopify GraphQL API',
          response: response.data,
        });
      }

      const userErrors = result.userErrors ?? [];
      const discount = result.automaticDiscountNode?.automaticDiscount;

      return {
        ...(discount?.status !== undefined && { status: discount.status }),
        ...(discount?.startsAt !== undefined && { startsAt: discount.startsAt }),
        ...(discount?.endsAt !== undefined && { endsAt: discount.endsAt }),
        userErrors,
      };
    },
  });
}
