// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteMetafieldDefinitionInputSchema = z.object({
  id: z
    .string()
    .describe(
      'The global ID of the metafield definition to delete. Example: "gid://shopify/MetafieldDefinition/1071456130"',
    ),
  deleteAllAssociatedMetafields: z
    .boolean()
    .optional()
    .describe(
      'Whether to delete all associated metafields. Must be true when deleting definitions under the $app namespace.',
    ),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string().optional(),
  code: z.string().optional(),
});

export const deleteMetafieldDefinitionOutputSchema = z.object({
  deletedDefinitionId: z.string().optional(),
  userErrors: z.array(UserErrorSchema),
});

export function deleteMetafieldDefinitionTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_metafield_definition',
    description: 'Delete a Shopify metafield definition.',
    inputSchema: deleteMetafieldDefinitionInputSchema,
    outputSchema: deleteMetafieldDefinitionOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteMetafieldDefinitionOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/metafieldDefinitionDelete
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation DeleteMetafieldDefinition($id: ID!, $deleteAllAssociatedMetafields: Boolean!) {
                        metafieldDefinitionDelete(id: $id, deleteAllAssociatedMetafields: $deleteAllAssociatedMetafields) {
                            deletedDefinitionId
                            userErrors {
                                field
                                message
                                code
                            }
                        }
                    }
                `,
          variables: {
            id: input.id,
            deleteAllAssociatedMetafields: input.deleteAllAssociatedMetafields ?? false,
          },
        },
        retries: 1,
      });

      const payload = z
        .object({
          data: z.object({
            metafieldDefinitionDelete: z.object({
              deletedDefinitionId: z.string().nullable().optional(),
              userErrors: z.array(
                z.object({
                  field: z.array(z.string()).nullable().optional(),
                  message: z.string().nullable().optional(),
                  code: z.string().nullable().optional(),
                }),
              ),
            }),
          }),
        })
        .parse(response.data);

      const result = payload.data.metafieldDefinitionDelete;

      return {
        ...(result.deletedDefinitionId != null && { deletedDefinitionId: result.deletedDefinitionId }),
        userErrors: result.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          ...(error.message != null && { message: error.message }),
          ...(error.code != null && { code: error.code }),
        })),
      };
    },
  });
}
