// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy, PlatformProxyRequest } from '../../../runtime/platform-proxy.js';

export const listFlowFoldersInputSchema = z.object({
  flowFolderOwnerEmail: z
    .string()
    .describe('Email of the flow owner whose folders (including personal and shared) should be included.'),
  cursor: z.string().optional().describe('Pagination cursor from the previous response. Omit for the first page.'),
});

const FolderSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
  })
  .passthrough();

export const listFlowFoldersOutputSchema = z.object({
  items: z.array(FolderSchema).nullable(),
  nextCursor: z.string().nullish(),
});

export function listFlowFoldersTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_flow_folders',
    description: 'List Gong Engage flow folders',
    inputSchema: listFlowFoldersInputSchema,
    outputSchema: listFlowFoldersOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listFlowFoldersOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const config: PlatformProxyRequest = {
        // https://help.gong.io/docs/gong-engage-api-capabilities
        endpoint: '/v2/flows/folders',
        params: {
          ...(input.flowFolderOwnerEmail !== undefined && { flowFolderOwnerEmail: input.flowFolderOwnerEmail }),
          ...(input.cursor !== undefined && { cursor: input.cursor }),
        },
        retries: 3,
      };

      const response = await platformProxy.get(config);

      const responseData = z
        .object({
          flowsFolders: z.array(z.unknown()).optional(),
          records: z
            .object({
              cursor: z.string().optional(),
            })
            .optional(),
        })
        .parse(response.data);

      const items = (responseData.flowsFolders || []).map(item => {
        return FolderSchema.parse(item);
      });

      return {
        items,
        ...(responseData.records?.cursor != null && { nextCursor: responseData.records.cursor }),
      };
    },
  });
}
