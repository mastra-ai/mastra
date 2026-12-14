// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteMetaobjectInputSchema = z.object({
  id: z.string().describe('The ID of the metaobject to delete. Example: "gid://shopify/Metaobject/515107504"'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
  code: z.string().optional(),
});

const ProviderResponseSchema = z.object({
  data: z
    .object({
      metaobjectDelete: z.object({
        deletedId: z.string().nullable().optional(),
        userErrors: z.array(UserErrorSchema),
      }),
    })
    .optional(),
  errors: z.array(z.unknown()).optional(),
});

export const deleteMetaobjectOutputSchema = z.object({
  deletedId: z.string().optional(),
  userErrors: z.array(UserErrorSchema),
});

export function deleteMetaobjectTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_metaobject',
    description: 'Delete a Shopify metaobject entry.',
    inputSchema: deleteMetaobjectInputSchema,
    outputSchema: deleteMetaobjectOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteMetaobjectOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-01/mutations/metaobjectDelete
        endpoint: '/admin/api/2026-01/graphql.json',
        data: {
          query: `
                    mutation DeleteMetaobject($id: ID!) {
                        metaobjectDelete(id: $id) {
                            deletedId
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
          },
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      if (providerResponse.errors && providerResponse.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL errors occurred from the Shopify API',
          errors: providerResponse.errors,
        });
      }

      const result = providerResponse.data?.metaobjectDelete;

      if (!result) {
        throw new platformProxy.ActionError({
          type: 'unexpected_response',
          message: 'Unexpected response from Shopify GraphQL API',
        });
      }

      return {
        ...(result.deletedId != null && { deletedId: result.deletedId }),
        userErrors: result.userErrors,
      };
    },
  });
}
