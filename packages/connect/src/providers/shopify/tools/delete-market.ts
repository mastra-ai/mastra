// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteMarketInputSchema = z.object({
  market_id: z.string().describe('The ID of the market to delete. Example: "gid://shopify/Market/1234567890"'),
});

const MarketUserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

const ProviderResponseSchema = z.object({
  data: z
    .object({
      marketDelete: z.object({
        deletedId: z.string().nullable().optional(),
        userErrors: z.array(MarketUserErrorSchema),
      }),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export const deleteMarketOutputSchema = z.object({
  success: z.boolean(),
  deleted_id: z.string().optional(),
  user_errors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
});

export function deleteMarketTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_market',
    description: 'Delete a Shopify market.',
    inputSchema: deleteMarketInputSchema,
    outputSchema: deleteMarketOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteMarketOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-04/mutations/marketDelete
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query: `
                    mutation MarketDelete($id: ID!) {
                        marketDelete(id: $id) {
                            deletedId
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            id: input.market_id,
          },
        },
        retries: 1,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      if (providerResponse.errors && providerResponse.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL errors occurred during market deletion.',
          errors: providerResponse.errors,
        });
      }

      const marketDelete = providerResponse.data?.marketDelete;
      if (!marketDelete) {
        throw new platformProxy.ActionError({
          type: 'unexpected_response',
          message: 'Unexpected response from Shopify: marketDelete data is missing.',
        });
      }

      return {
        success: marketDelete.userErrors.length === 0 && marketDelete.deletedId != null,
        ...(marketDelete.deletedId != null && { deleted_id: marketDelete.deletedId }),
        user_errors: marketDelete.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          message: error.message,
        })),
      };
    },
  });
}
