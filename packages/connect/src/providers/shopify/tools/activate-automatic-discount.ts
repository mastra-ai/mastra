// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const activateAutomaticDiscountInputSchema = z.object({
  id: z
    .string()
    .describe('The ID of the automatic discount to activate. Example: gid://shopify/DiscountAutomaticNode/123'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

export const activateAutomaticDiscountOutputSchema = z.object({
  status: z.string().optional(),
  userErrors: z.array(UserErrorSchema).optional(),
});

export function activateAutomaticDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_activate_automatic_discount',
    description: 'Activate an automatic Shopify discount.',
    inputSchema: activateAutomaticDiscountInputSchema,
    outputSchema: activateAutomaticDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof activateAutomaticDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/discountAutomaticActivate
      const response = await platformProxy.post({
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation discountAutomaticActivate($id: ID!) {
                        discountAutomaticActivate(id: $id) {
                            automaticDiscountNode {
                                id
                                automaticDiscount {
                                    ... on DiscountAutomaticBasic {
                                        status
                                    }
                                    ... on DiscountAutomaticBxgy {
                                        status
                                    }
                                    ... on DiscountAutomaticFreeShipping {
                                        status
                                    }
                                    ... on DiscountAutomaticApp {
                                        status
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
            id: input.id,
          },
        },
        retries: 1,
      });

      const payload = z
        .object({
          data: z
            .object({
              discountAutomaticActivate: z
                .object({
                  automaticDiscountNode: z
                    .object({
                      automaticDiscount: z
                        .object({
                          status: z.string().optional(),
                        })
                        .optional(),
                    })
                    .optional(),
                  userErrors: z.array(
                    z.object({
                      field: z.array(z.string()).optional().nullable(),
                      message: z.string(),
                    }),
                  ),
                })
                .optional(),
            })
            .optional(),
          errors: z
            .array(
              z.object({
                message: z.string(),
              }),
            )
            .optional(),
        })
        .parse(response.data);

      const result = payload.data?.discountAutomaticActivate;

      if (!result) {
        const graphQLErrors = payload.errors?.map(error => error.message).join(', ');
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: graphQLErrors || 'Failed to activate automatic discount',
        });
      }

      return {
        ...(result.automaticDiscountNode?.automaticDiscount?.status != null && {
          status: result.automaticDiscountNode.automaticDiscount.status,
        }),
        userErrors: result.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          message: error.message,
        })),
      };
    },
  });
}
