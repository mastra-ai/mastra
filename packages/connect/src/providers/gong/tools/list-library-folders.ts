// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listLibraryFoldersInputSchema = z.object({
  workspaceId: z
    .string()
    .optional()
    .describe('Workspace identifier to filter folders by workspace. Example: "7273476131570014205"'),
});

const ProviderFolderSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  parentFolderId: z.string().nullish(),
  createdBy: z.string().nullish(),
  updated: z.string().nullable(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  folders: z.array(z.unknown()).nullish(),
});

export const listLibraryFoldersOutputSchema = z.object({
  requestId: z.string().optional(),
  folders: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().nullable(),
        parentFolderId: z.string().nullish(),
        createdBy: z.string().nullish(),
        updated: z.string().nullable(),
      }),
    )
    .nullable(),
});

export function listLibraryFoldersTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_library_folders',
    description: 'Retrieve all Gong library folders.',
    inputSchema: listLibraryFoldersInputSchema,
    outputSchema: listLibraryFoldersOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listLibraryFoldersOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // @allowTryCatch Library folders endpoint is plan-gated and returns 401 or 404 on standard accounts.
      // We treat these as a valid empty result instead of a hard failure.
      try {
        // https://help.gong.io/apidocs/retrieve-library-folders-v2libraryfolders
        const response = await platformProxy.get({
          endpoint: '/v2/library/folders',
          params: {
            ...(input.workspaceId !== undefined && { workspaceId: input.workspaceId }),
          },
          retries: 3,
        });

        if (response.status && (response.status === 401 || response.status === 404)) {
          return {
            folders: [],
          };
        }

        const parsed = ProviderResponseSchema.parse(response.data);

        const folders = [];
        for (const item of parsed.folders ?? []) {
          const folderResult = ProviderFolderSchema.safeParse(item);
          if (folderResult.success) {
            folders.push({
              id: folderResult.data.id,
              name: folderResult.data.name,
              ...(folderResult.data.parentFolderId != null && { parentFolderId: folderResult.data.parentFolderId }),
              createdBy: folderResult.data.createdBy,
              updated: folderResult.data.updated,
            });
          }
        }

        return {
          folders,
          ...(parsed.requestId != null && { requestId: parsed.requestId }),
        };
      } catch (err) {
        if (err instanceof platformProxy.ActionError) {
          throw err;
        }
        if (err && typeof err === 'object' && 'status' in err && (err.status === 404 || err.status === 401)) {
          return {
            folders: [],
          };
        }
        throw new platformProxy.ActionError({
          type: 'provider_error',
          message:
            err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
              ? err.message
              : 'Unknown error retrieving library folders',
        });
      }
    },
  });
}
