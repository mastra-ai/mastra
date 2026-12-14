// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const tagsRemoveInputSchema = z.object({
  id: z
    .string()
    .describe('The global ID of the Shopify resource to remove tags from. Example: "gid://shopify/Customer/544365967"'),
  tags: z.array(z.string()).describe('The tags to remove from the resource. Example: ["tag1", "tag2"]'),
});

const UserErrorSchema = z.object({
  message: z.string(),
});

const ProviderResponseSchema = z.object({
  data: z.object({
    tagsRemove: z.object({
      node: z
        .object({
          id: z.string(),
        })
        .nullable(),
      userErrors: z.array(UserErrorSchema),
    }),
  }),
});

export const tagsRemoveOutputSchema = z.object({
  id: z.string().describe('The global ID of the resource that was updated.'),
  user_errors: z.array(z.object({ message: z.string() })).describe('Any errors that occurred during the mutation.'),
});

export function tagsRemoveTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_tags_remove',
    description: 'Remove tags from a Shopify resource.',
    inputSchema: tagsRemoveInputSchema,
    outputSchema: tagsRemoveOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof tagsRemoveOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/tagsRemove
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `mutation removeTags($id: ID!, $tags: [String!]!) {
                    tagsRemove(id: $id, tags: $tags) {
                        node {
                            id
                        }
                        userErrors {
                            message
                        }
                    }
                }`,
          variables: {
            id: input.id,
            tags: input.tags,
          },
        },
        retries: 3,
      });

      const parsed = ProviderResponseSchema.safeParse(response.data);
      if (!parsed.success) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'The Shopify API returned an unexpected response format.',
          details: parsed.error.issues,
        });
      }

      const result = parsed.data.data.tagsRemove;

      if (result.userErrors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'mutation_error',
          message: result.userErrors.map(err => err.message).join('; '),
          user_errors: result.userErrors,
        });
      }

      if (!result.node) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: `Resource not found for id: ${input.id}`,
        });
      }

      return {
        id: result.node.id,
        user_errors: [],
      };
    },
  });
}
