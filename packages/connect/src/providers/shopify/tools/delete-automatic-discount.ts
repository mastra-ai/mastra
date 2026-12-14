// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const deleteAutomaticDiscountInputSchema = z.object({
  id: z
    .string()
    .describe('The ID of the automatic discount to delete. Example: "gid://shopify/DiscountAutomaticNode/123"'),
});

const DiscountUserErrorSchema = z.object({
  field: z.array(z.string()).nullable().optional(),
  code: z.string().nullable().optional(),
  message: z.string(),
});

export const deleteAutomaticDiscountOutputSchema = z.object({
  success: z.boolean(),
  deletedAutomaticDiscountId: z.string().optional(),
  userErrors: z.array(DiscountUserErrorSchema).optional(),
});

const GraphQLResponseSchema = z.object({
  data: z.object({
    discountAutomaticDelete: z.object({
      deletedAutomaticDiscountId: z.string().nullable().optional(),
      userErrors: z.array(DiscountUserErrorSchema),
    }),
  }),
  errors: z.array(z.unknown()).optional(),
});

export function deleteAutomaticDiscountTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_automatic_discount',
    description: 'Delete an automatic Shopify discount.',
    inputSchema: deleteAutomaticDiscountInputSchema,
    outputSchema: deleteAutomaticDiscountOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteAutomaticDiscountOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/discountAutomaticDelete
        endpoint: '/admin/api/2026-01/graphql.json',
        data: {
          query: `
                    mutation discountAutomaticDelete($id: ID!) {
                        discountAutomaticDelete(id: $id) {
                            deletedAutomaticDiscountId
                            userErrors {
                                field
                                code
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
      };

      const response = await platformProxy.post(config);

      const parsed = GraphQLResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response from Shopify API',
          details: parsed.error.issues,
        });
      }

      if (parsed.data.errors && parsed.data.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL execution error',
          errors: parsed.data.errors,
        });
      }

      const result = parsed.data.data.discountAutomaticDelete;
      const success = result.deletedAutomaticDiscountId != null && result.userErrors.length === 0;

      return {
        success,
        ...(result.deletedAutomaticDiscountId != null && {
          deletedAutomaticDiscountId: result.deletedAutomaticDiscountId,
        }),
        ...(result.userErrors.length > 0 && { userErrors: result.userErrors }),
      };
    },
  });
}
