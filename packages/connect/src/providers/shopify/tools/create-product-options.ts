// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

const OptionValueCreateInputSchema = z.object({
  name: z.string(),
  linkedMetafieldValue: z.string().optional(),
});

const OptionCreateInputSchema = z.object({
  name: z.string(),
  position: z.number().optional(),
  values: z.array(OptionValueCreateInputSchema),
});

export const createProductOptionsInputSchema = z.object({
  productId: z.string().describe('The ID of the product to update. Example: "gid://shopify/Product/20995642"'),
  options: z.array(OptionCreateInputSchema),
  variantStrategy: z.string().optional().describe('The variant strategy. Example: "LEAVE_AS_IS" or "CREATE"'),
});

const UserErrorSchema = z.object({
  code: z.string().optional(),
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const ProductOptionValueSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  hasVariants: z.boolean(),
});

const ProductOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  position: z.number(),
  values: z.array(z.string()),
  optionValues: z.array(ProductOptionValueSchema).optional(),
});

export const createProductOptionsOutputSchema = z.object({
  options: z.array(ProductOptionSchema),
  userErrors: z.array(UserErrorSchema),
});

export function createProductOptionsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_product_options',
    description: 'Create one or more options on a Shopify product.',
    inputSchema: createProductOptionsInputSchema,
    outputSchema: createProductOptionsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createProductOptionsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/productOptionsCreate
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `mutation productOptionsCreate($productId: ID!, $options: [OptionCreateInput!]!, $variantStrategy: ProductOptionCreateVariantStrategy) {
                    productOptionsCreate(productId: $productId, options: $options, variantStrategy: $variantStrategy) {
                        userErrors {
                            code
                            field
                            message
                        }
                        product {
                            options {
                                id
                                name
                                position
                                values
                                optionValues {
                                    id
                                    name
                                    hasVariants
                                }
                            }
                        }
                    }
                }`,
          variables: {
            productId: input.productId,
            options: input.options,
            ...(input.variantStrategy !== undefined && { variantStrategy: input.variantStrategy }),
          },
        },
        retries: 3,
      };

      const response = await platformProxy.post(config);

      const ProviderResponseSchema = z.object({
        data: z
          .object({
            productOptionsCreate: z
              .object({
                userErrors: z.array(
                  z.object({
                    code: z.string().optional(),
                    field: z.array(z.string()).optional(),
                    message: z.string(),
                  }),
                ),
                product: z
                  .object({
                    options: z
                      .array(
                        z.object({
                          id: z.string(),
                          name: z.string(),
                          position: z.number(),
                          values: z.array(z.string()),
                          optionValues: z
                            .array(
                              z.object({
                                id: z.string().optional(),
                                name: z.string(),
                                hasVariants: z.boolean(),
                              }),
                            )
                            .optional(),
                        }),
                      )
                      .optional(),
                  })
                  .optional(),
              })
              .optional(),
          })
          .optional(),
        errors: z.array(z.unknown()).optional(),
      });

      const body = ProviderResponseSchema.parse(response.data);

      if (body.errors && body.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL errors occurred',
          errors: body.errors,
        });
      }

      const result = body.data?.productOptionsCreate;

      if (!result) {
        throw new platformProxy.ActionError({
          type: 'missing_response',
          message: 'Unexpected response from Shopify',
        });
      }

      return {
        options: result.product?.options ?? [],
        userErrors: result.userErrors ?? [],
      };
    },
  });
}
