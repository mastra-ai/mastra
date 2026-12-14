// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteProductInputSchema = z.object({
  productId: z.string().describe('The GraphQL ID (GID) of the product to delete. Example: "gid://shopify/Product/123"'),
});

const ProviderResponseSchema = z.object({
  data: z
    .object({
      productDelete: z
        .object({
          deletedProductId: z.string().nullable().optional(),
          userErrors: z.array(
            z.object({
              field: z.array(z.string()).nullable().optional(),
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
        extensions: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

export const deleteProductOutputSchema = z.object({
  deletedProductId: z.string().optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).nullable().optional(),
      message: z.string(),
    }),
  ),
});

export function deleteProductTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_product',
    description: 'Delete a Shopify product by GraphQL ID.',
    inputSchema: deleteProductInputSchema,
    outputSchema: deleteProductOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteProductOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2024-10/mutations/productDelete
        endpoint: '/admin/api/2024-10/graphql.json',
        data: {
          query: `
                    mutation productDelete($input: ProductDeleteInput!) {
                        productDelete(input: $input) {
                            deletedProductId
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            input: {
              id: input.productId,
            },
          },
        },
        retries: 10,
      });

      const payload = ProviderResponseSchema.parse(response.data);

      if (payload.errors && payload.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: payload.errors.map(e => e.message).join(', '),
        });
      }

      const productDelete = payload.data?.productDelete;

      if (!productDelete) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Missing productDelete data in response',
        });
      }

      return {
        ...(productDelete.deletedProductId != null && {
          deletedProductId: productDelete.deletedProductId,
        }),
        userErrors: productDelete.userErrors,
      };
    },
  });
}
