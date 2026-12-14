// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getFileInputSchema = z.object({
  id: z.string().describe('The GraphQL ID of the Shopify file. Example: "gid://shopify/MediaImage/1234567890"'),
});

const ProviderPreviewImageSchema = z.object({
  url: z.string().optional(),
});

const ProviderPreviewSchema = z.object({
  image: ProviderPreviewImageSchema.optional(),
});

const ProviderNodeSchema = z.object({
  __typename: z.string().optional(),
  alt: z.string().nullable().optional(),
  createdAt: z.string().nullable().optional(),
  preview: ProviderPreviewSchema.nullable().optional(),
  url: z.string().nullable().optional(),
  mediaContentType: z.string().nullable().optional(),
  image: z
    .object({
      url: z.string().optional(),
    })
    .optional(),
  originalSource: z
    .object({
      url: z.string().optional(),
    })
    .optional(),
  embeddedUrl: z.string().nullable().optional(),
});

export const getFileOutputSchema = z.object({
  preview: ProviderPreviewSchema.optional(),
  url: z.string().optional(),
  alt: z.string().optional(),
  mediaContentType: z.string().optional(),
  createdAt: z.string().optional(),
});

export function getFileTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_get_file',
    description: 'Retrieve a Shopify file resource by GraphQL ID.',
    inputSchema: getFileInputSchema,
    outputSchema: getFileOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getFileOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://shopify.dev/docs/api/admin-graphql/latest/queries/node
        endpoint: '/admin/api/2025-01/graphql.json',
        data: {
          query: `
                    query GetFile($id: ID!) {
                        node(id: $id) {
                            ... on File {
                                __typename
                                alt
                                createdAt
                                preview {
                                    image {
                                        url
                                    }
                                }
                                ... on GenericFile {
                                    url
                                }
                                ... on MediaImage {
                                    image {
                                        url
                                    }
                                    mediaContentType
                                }
                                ... on Video {
                                    originalSource {
                                        url
                                    }
                                    mediaContentType
                                }
                                ... on ExternalVideo {
                                    embeddedUrl
                                    mediaContentType
                                }
                                ... on Model3d {
                                    mediaContentType
                                }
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

      const GraphQLResponseSchema = z.object({
        data: z.unknown().optional(),
        errors: z.array(z.unknown()).optional(),
      });

      const body = GraphQLResponseSchema.parse(response.data);

      if (body.errors && body.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message: 'GraphQL error from Shopify',
          errors: body.errors,
        });
      }

      if (!body.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'File not found',
          id: input.id,
        });
      }

      const DataSchema = z.object({
        node: z.unknown().optional(),
      });

      const data = DataSchema.parse(body.data);
      const node = data.node;

      if (!node) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'File not found',
          id: input.id,
        });
      }

      const file = ProviderNodeSchema.parse(node);

      let url: string | undefined;
      if (file.__typename === 'GenericFile') {
        url = file.url ?? undefined;
      } else if (file.__typename === 'MediaImage') {
        url = file.image?.url;
      } else if (file.__typename === 'Video') {
        url = file.originalSource?.url;
      } else if (file.__typename === 'ExternalVideo') {
        url = file.embeddedUrl ?? undefined;
      }

      return {
        ...(file.preview != null && { preview: file.preview }),
        ...(url !== undefined && { url }),
        ...(file.alt != null && { alt: file.alt }),
        ...(file.mediaContentType != null && { mediaContentType: file.mediaContentType }),
        ...(file.createdAt != null && { createdAt: file.createdAt }),
      };
    },
  });
}
