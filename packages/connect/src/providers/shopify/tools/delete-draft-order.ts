// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteDraftOrderInputSchema = z.object({
  id: z.string().describe('Draft order GID. Example: "gid://shopify/DraftOrder/1234567890"'),
});

const ProviderUserErrorSchema = z.object({
  field: z.array(z.string()).nullable().optional(),
  message: z.string(),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    draftOrderDelete: z.object({
      deletedId: z.string().nullable().optional(),
      userErrors: z.array(ProviderUserErrorSchema),
    }),
  }),
});

export const deleteDraftOrderOutputSchema = z.object({
  deletedId: z.string().optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
});

export function deleteDraftOrderTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_draft_order',
    description: 'Delete a Shopify draft order.',
    inputSchema: deleteDraftOrderInputSchema,
    outputSchema: deleteDraftOrderOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteDraftOrderOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-01/mutations/draftOrderDelete
        endpoint: '/admin/api/2025-01/graphql.json',
        data: {
          query: `
                    mutation draftOrderDelete($input: DraftOrderDeleteInput!) {
                        draftOrderDelete(input: $input) {
                            deletedId
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            input: {
              id: input.id,
            },
          },
        },
        retries: 3,
      });

      const payload = ProviderResponseSchema.parse(response.data);
      const draftOrderDelete = payload.data.draftOrderDelete;

      return {
        ...(draftOrderDelete.deletedId != null && { deletedId: draftOrderDelete.deletedId }),
        userErrors: draftOrderDelete.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          message: error.message,
        })),
      };
    },
  });
}
