// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteDiscountCodeInputSchema = z.object({
  id: z.string().describe('The ID of the code discount to delete. Example: "gid://shopify/DiscountCodeNode/123"'),
});

const ProviderDiscountUserErrorSchema = z.object({
  field: z.array(z.string()).optional().nullable(),
  code: z.string().optional().nullable(),
  message: z.string().optional().nullable(),
});

const ProviderDiscountCodeDeletePayloadSchema = z.object({
  deletedCodeDiscountId: z.string().optional().nullable(),
  userErrors: z.array(ProviderDiscountUserErrorSchema),
});

export const deleteDiscountCodeOutputSchema = z.object({
  deletedCodeDiscountId: z.string().optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      code: z.string().optional(),
      message: z.string().optional(),
    }),
  ),
});

export function deleteDiscountCodeTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_discount_code',
    description: 'Delete a code-based Shopify discount.',
    inputSchema: deleteDiscountCodeInputSchema,
    outputSchema: deleteDiscountCodeOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteDiscountCodeOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/discountCodeDelete
        endpoint: '/admin/api/2026-01/graphql.json',
        data: {
          query: `mutation discountCodeDelete($id: ID!) {
                    discountCodeDelete(id: $id) {
                        deletedCodeDiscountId
                        userErrors {
                            field
                            code
                            message
                        }
                    }
                }`,
          variables: {
            id: input.id,
          },
        },
        retries: 3,
      });

      const body = z
        .object({
          data: z.object({
            discountCodeDelete: ProviderDiscountCodeDeletePayloadSchema,
          }),
        })
        .parse(response.data);

      const payload = body.data.discountCodeDelete;

      return {
        ...(payload.deletedCodeDiscountId != null && { deletedCodeDiscountId: payload.deletedCodeDiscountId }),
        userErrors: payload.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          ...(error.code != null && { code: error.code }),
          ...(error.message != null && { message: error.message }),
        })),
      };
    },
  });
}
