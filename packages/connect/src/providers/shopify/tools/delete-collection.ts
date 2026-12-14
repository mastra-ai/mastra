// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteCollectionInputSchema = z.object({
  id: z.string().describe('The GraphQL ID of the collection to delete. Example: "gid://shopify/Collection/1009501285"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()),
  message: z.string(),
});

export const deleteCollectionOutputSchema = z.object({
  deletedCollectionId: z.string().optional(),
  userErrors: z.array(UserErrorSchema),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    collectionDelete: z
      .object({
        deletedCollectionId: z.string().nullable().optional(),
        userErrors: z.array(UserErrorSchema),
      })
      .nullable(),
  }),
});

export function deleteCollectionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_collection',
    description: 'Delete a Shopify collection by GraphQL ID.',
    inputSchema: deleteCollectionInputSchema,
    outputSchema: deleteCollectionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteCollectionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2025-04/mutations/collectionDelete
        endpoint: '/admin/api/2025-04/graphql.json',
        data: {
          query: `
                    mutation collectionDelete($input: CollectionDeleteInput!) {
                        collectionDelete(input: $input) {
                            deletedCollectionId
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
      const collectionDelete = payload.data.collectionDelete;

      if (!collectionDelete) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message:
            'The collectionDelete mutation returned null. This can happen when the shop plan does not allow collection deletion.',
        });
      }

      return {
        ...(collectionDelete.deletedCollectionId != null && {
          deletedCollectionId: collectionDelete.deletedCollectionId,
        }),
        userErrors: collectionDelete.userErrors,
      };
    },
  });
}
