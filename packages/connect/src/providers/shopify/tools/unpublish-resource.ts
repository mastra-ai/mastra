// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const PublicationInputSchema = z.object({
  publicationId: z.string().optional().describe('Publication GID. Example: "gid://shopify/Publication/762454635"'),
  channelId: z.string().optional().describe('Channel GID. Example: "gid://shopify/Channel/762454635"'),
  publishDate: z.string().optional().describe('Publish date in ISO 8601 format. Example: "2024-11-14T11:45:48-05:00"'),
});

export const unpublishResourceInputSchema = z.object({
  id: z.string().describe('Resource GID to unpublish. Example: "gid://shopify/Product/108828309"'),
  input: z
    .array(PublicationInputSchema)
    .describe('Array of PublicationInput objects specifying publications to unpublish from.'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).optional(),
  message: z.string(),
});

export const unpublishResourceOutputSchema = z.object({
  publishable: z.record(z.string(), z.unknown()).optional(),
  userErrors: z.array(UserErrorSchema),
});

const GraphQLResponseSchema = z.object({
  data: z.object({
    publishableUnpublish: z.object({
      publishable: z.record(z.string(), z.unknown()).nullable().optional(),
      userErrors: z.array(UserErrorSchema).optional(),
    }),
  }),
});

export function unpublishResourceTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_unpublish_resource',
    description: 'Unpublish a Shopify resource from one or more sales channels.',
    inputSchema: unpublishResourceInputSchema,
    outputSchema: unpublishResourceOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof unpublishResourceOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/2026-04/mutations/publishableUnpublish
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation publishableUnpublish($id: ID!, $input: [PublicationInput!]!) {
                        publishableUnpublish(id: $id, input: $input) {
                            publishable {
                                ... on Product {
                                    id
                                }
                                ... on Collection {
                                    id
                                }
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
            input: input.input,
          },
        },
        retries: 1,
      });

      const payload = response.data;

      if (payload && typeof payload === 'object' && 'errors' in payload) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: 'GraphQL mutation returned errors.',
          errors: payload.errors,
        });
      }

      const parsed = GraphQLResponseSchema.parse(payload);

      return {
        ...(parsed.data.publishableUnpublish.publishable != null && {
          publishable: parsed.data.publishableUnpublish.publishable,
        }),
        userErrors: parsed.data.publishableUnpublish.userErrors ?? [],
      };
    },
  });
}
