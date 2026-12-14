// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteUrlRedirectInputSchema = z.object({
  id: z.string().describe('The ID of the URL redirect to delete. Example: "gid://shopify/UrlRedirect/905192165"'),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    urlRedirectDelete: z.object({
      deletedUrlRedirectId: z.string().optional().nullable(),
      userErrors: z.array(
        z.object({
          field: z.array(z.string()).optional(),
          message: z.string(),
        }),
      ),
    }),
  }),
});

export const deleteUrlRedirectOutputSchema = z.object({
  deletedUrlRedirectId: z.string().optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
});

export function deleteUrlRedirectTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_url_redirect',
    description: 'Delete a URL redirect from a Shopify store.',
    inputSchema: deleteUrlRedirectInputSchema,
    outputSchema: deleteUrlRedirectOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteUrlRedirectOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://shopify.dev/docs/api/admin-graphql/2025-07/mutations/urlRedirectDelete
      const response = await platformProxy.post({
        endpoint: '/admin/api/2025-07/graphql.json',
        data: {
          query: `
                    mutation UrlRedirectDelete($id: ID!) {
                        urlRedirectDelete(id: $id) {
                            deletedUrlRedirectId
                            userErrors {
                                field
                                message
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

      const parsed = ProviderResponseSchema.parse(response.data);
      const result = parsed.data.urlRedirectDelete;

      return {
        ...(result.deletedUrlRedirectId != null && { deletedUrlRedirectId: result.deletedUrlRedirectId }),
        userErrors: result.userErrors.map(error => ({
          ...(error.field != null && { field: error.field }),
          message: error.message,
        })),
      };
    },
  });
}
