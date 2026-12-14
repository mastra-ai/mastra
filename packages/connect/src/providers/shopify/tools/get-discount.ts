// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getDiscountInputSchema = z.object({
  id: z.string().describe('The GraphQL ID of the DiscountNode. Example: "gid://shopify/DiscountNode/123456789"'),
});

const ProviderDiscountSchema = z.object({
  __typename: z.string(),
  title: z.string(),
  status: z.string(),
  summary: z.string().optional().nullable(),
});

const ProviderResponseSchema = z.object({
  data: z
    .object({
      discountNode: z
        .object({
          id: z.string(),
          discount: ProviderDiscountSchema.nullable(),
        })
        .nullable(),
    })
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export const getDiscountOutputSchema = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  status: z.string(),
  summary: z.string().optional(),
});

export function getDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_discount',
    description: 'Retrieve a Shopify discount node by GraphQL ID.',
    inputSchema: getDiscountInputSchema,
    outputSchema: getDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const query = `
            query discountNode($id: ID!) {
                discountNode(id: $id) {
                    id
                    discount {
                        __typename
                        ... on DiscountCodeBasic {
                            title
                            summary
                            status
                        }
                        ... on DiscountAutomaticBasic {
                            title
                            summary
                            status
                        }
                        ... on DiscountCodeBxgy {
                            title
                            summary
                            status
                        }
                        ... on DiscountAutomaticBxgy {
                            title
                            summary
                            status
                        }
                        ... on DiscountCodeFreeShipping {
                            title
                            summary
                            status
                        }
                        ... on DiscountCodeApp {
                            title
                            status
                        }
                        ... on DiscountAutomaticApp {
                            title
                            status
                        }
                    }
                }
            }
        `;

      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-10/queries/discountNode
        endpoint: 'admin/api/2025-10/graphql.json',
        data: {
          query,
          variables: { id: input.id },
        },
        retries: 3,
      });

      const body = ProviderResponseSchema.parse(response.data);

      const firstError = body.errors?.[0];
      if (firstError) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: firstError.message,
          id: input.id,
        });
      }

      const discountNode = body.data?.discountNode;
      if (!discountNode || !discountNode.discount) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Discount not found',
          id: input.id,
        });
      }

      const discount = discountNode.discount;

      return {
        id: discountNode.id,
        type: discount.__typename,
        title: discount.title,
        status: discount.status,
        ...(discount.summary != null && { summary: discount.summary }),
      };
    },
  });
}
