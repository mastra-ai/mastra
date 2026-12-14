// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const updateUrlRedirectInputSchema = z.object({
  id: z.string().describe('The ID of the URL redirect to update. Example: "gid://shopify/UrlRedirect/1234567890"'),
  path: z.string().optional().describe('The old path to be redirected from.'),
  target: z.string().optional().describe('The target location where the user will be redirected to.'),
});

const UrlRedirectSchema = z.object({
  id: z.string(),
  path: z.string(),
  target: z.string(),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).nullable().optional(),
  message: z.string(),
  code: z.string().nullable().optional(),
});

export const updateUrlRedirectOutputSchema = z.object({
  urlRedirect: UrlRedirectSchema.optional(),
  userErrors: z.array(
    z.object({
      field: z.array(z.string()).optional(),
      message: z.string(),
    }),
  ),
});

export function updateUrlRedirectTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_update_url_redirect',
    description: 'Update a URL redirect in a Shopify store.',
    inputSchema: updateUrlRedirectInputSchema,
    outputSchema: updateUrlRedirectOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateUrlRedirectOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/2025-07/mutations/urlRedirectUpdate
        endpoint: '/admin/api/2025-07/graphql.json',
        data: {
          query: `
                    mutation UrlRedirectUpdate($id: ID!, $urlRedirect: UrlRedirectInput!) {
                        urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) {
                            urlRedirect {
                                id
                                path
                                target
                            }
                            userErrors {
                                field
                                message
                            }
                        }
                    }
                `,
          variables: {
            id: input.id,
            urlRedirect: {
              ...(input.path !== undefined && { path: input.path }),
              ...(input.target !== undefined && { target: input.target }),
            },
          },
        },
        retries: 1,
      };

      const response = await platformProxy.post(config);

      const PayloadSchema = z.object({
        data: z.object({
          urlRedirectUpdate: z.object({
            urlRedirect: UrlRedirectSchema.nullable().optional(),
            userErrors: z.array(UserErrorSchema),
          }),
        }),
      });

      const parsed = PayloadSchema.parse(response.data);
      const result = parsed.data.urlRedirectUpdate;

      return {
        ...(result.urlRedirect != null && { urlRedirect: result.urlRedirect }),
        userErrors: result.userErrors.map(err => ({
          ...(err.field != null && { field: err.field }),
          message: err.message,
        })),
      };
    },
  });
}
