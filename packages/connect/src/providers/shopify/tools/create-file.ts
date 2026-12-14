// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

const FileCreateInputSchema = z.object({
  alt: z.string().optional(),
  contentType: z.string().optional(),
  duplicateResolutionMode: z.string().optional(),
  filename: z.string().optional(),
  originalSource: z.string(),
});

export const createFileInputSchema = z.object({
  files: z.array(FileCreateInputSchema),
});

const UserErrorSchema = z.object({
  code: z.string().optional(),
  field: z.array(z.string()).optional(),
  message: z.string(),
});

export const createFileOutputSchema = z.object({
  files: z.array(z.unknown()).optional(),
  userErrors: z.array(UserErrorSchema),
});

export function createFileTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_create_file',
    description: 'Create a file resource in Shopify after staging an upload',
    inputSchema: createFileInputSchema,
    outputSchema: createFileOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createFileOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/fileCreate
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation fileCreate($files: [FileCreateInput!]!) {
                        fileCreate(files: $files) {
                            files {
                                id
                                fileStatus
                                alt
                                createdAt
                                updatedAt
                                ... on MediaImage {
                                    image {
                                        url
                                        width
                                        height
                                    }
                                }
                                ... on GenericFile {
                                    url
                                }
                            }
                            userErrors {
                                field
                                message
                                code
                            }
                        }
                    }
                `,
          variables: {
            files: input.files,
          },
        },
        retries: 3,
      };
      const response = await platformProxy.post(config);

      const graphqlResponse = z
        .object({
          data: z
            .object({
              fileCreate: z.object({
                files: z.array(z.unknown()).optional(),
                userErrors: z.array(UserErrorSchema),
              }),
            })
            .optional(),
          errors: z.array(z.object({ message: z.string() })).optional(),
        })
        .parse(response.data);

      if (graphqlResponse.errors && graphqlResponse.errors.length > 0) {
        throw new platformProxy.ActionError({
          type: 'graphql_error',
          message: graphqlResponse.errors.map(e => e.message).join(', '),
        });
      }

      if (!graphqlResponse.data) {
        throw new platformProxy.ActionError({
          type: 'missing_data',
          message: 'No data returned from Shopify',
        });
      }

      return {
        files: graphqlResponse.data.fileCreate.files,
        userErrors: graphqlResponse.data.fileCreate.userErrors,
      };
    },
  });
}
