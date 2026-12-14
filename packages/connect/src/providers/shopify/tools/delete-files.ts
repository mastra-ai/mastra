// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const deleteFilesInputSchema = z.object({
  fileIds: z
    .array(z.string())
    .describe('Array of Shopify file GIDs to delete. Example: ["gid://shopify/MediaImage/123"]'),
});

const UserErrorSchema = z.object({
  field: z.array(z.string()).nullable().optional(),
  message: z.string(),
  code: z.string().nullable().optional(),
});

export const deleteFilesOutputSchema = z.object({
  deletedFileIds: z.array(z.string()).nullable().optional(),
  userErrors: z.array(UserErrorSchema).nullable().optional(),
});

const FileDeleteResponseSchema = z.object({
  data: z.object({
    fileDelete: z.object({
      deletedFileIds: z.array(z.string()).nullable().optional(),
      userErrors: z.array(UserErrorSchema).nullable().optional(),
    }),
  }),
});

export function deleteFilesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'shopify_delete_files',
    description: 'Delete one or more Shopify file resources.',
    inputSchema: deleteFilesInputSchema,
    outputSchema: deleteFilesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteFilesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://shopify.dev/docs/api/admin-graphql/latest/mutations/fileDelete
        endpoint: '/admin/api/2026-04/graphql.json',
        data: {
          query: `
                    mutation fileDelete($fileIds: [ID!]!) {
                        fileDelete(fileIds: $fileIds) {
                            deletedFileIds
                            userErrors {
                                field
                                message
                                code
                            }
                        }
                    }
                `,
          variables: {
            fileIds: input.fileIds,
          },
        },
        retries: 1,
      };

      const response = await platformProxy.post(config);

      const parsed = FileDeleteResponseSchema.parse(response.data);
      const result = parsed.data.fileDelete;

      return {
        ...(result.deletedFileIds !== undefined &&
          result.deletedFileIds !== null && { deletedFileIds: result.deletedFileIds }),
        ...(result.userErrors !== undefined && result.userErrors !== null && { userErrors: result.userErrors }),
      };
    },
  });
}
