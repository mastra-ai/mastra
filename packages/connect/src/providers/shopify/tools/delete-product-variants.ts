// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteProductVariantsInputSchema = z.object({
  product_id: z.string().describe('The GraphQL global ID of the product. Example: "gid://shopify/Product/20995642"'),
  variant_ids: z
    .array(z.string())
    .describe(
      'An array of GraphQL global IDs of the product variants to delete. Example: ["gid://shopify/ProductVariant/30322695"]',
    ),
});

const ProviderUserErrorSchema = z.object({
  field: z.array(z.string()),
  message: z.string(),
});

const ProviderProductSchema = z.object({
  id: z.string(),
  title: z.string(),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    productVariantsBulkDelete: z.object({
      product: ProviderProductSchema.nullable(),
      userErrors: z.array(ProviderUserErrorSchema),
    }),
  }),
});

export const deleteProductVariantsOutputSchema = z.object({
  product_id: z.string().optional(),
  product_title: z.string().optional(),
  deleted_variant_ids: z.array(z.string()),
});

export function deleteProductVariantsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_product_variants',
    description: 'Delete one or more variants from a Shopify product.',
    inputSchema: deleteProductVariantsInputSchema,
    outputSchema: deleteProductVariantsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteProductVariantsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-10/mutations/productVariantsBulkDelete
        endpoint: '/admin/api/2025-10/graphql.json',
        data: {
          query: `mutation ProductVariantsDelete($productId: ID!, $variantsIds: [ID!]!) {
                    productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
                        product {
                            id
                            title
                        }
                        userErrors {
                            field
                            message
                        }
                    }
                }`,
          variables: {
            productId: input.product_id,
            variantsIds: input.variant_ids,
          },
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);
      const result = providerResponse.data.productVariantsBulkDelete;

      if (result.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: result.userErrors.map(error => error.message).join('; '),
          user_errors: result.userErrors,
        });
      }

      if (result.product == null) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Shopify did not confirm variant deletion',
        });
      }
      return {
        ...(result.product != null && { product_id: result.product.id }),
        ...(result.product != null && { product_title: result.product.title }),
        deleted_variant_ids: input.variant_ids,
      };
    },
  });
}
