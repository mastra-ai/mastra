// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listWorkspacesInputSchema = z.object({});

const WorkspaceSchema = z.object({
  id: z.string().describe('Gong unique identifier for the workspace. Example: "12345678901234567890"'),
  name: z.string().describe('The name of the workspace. Example: "Sales"').nullish(),
  description: z.string().describe('The description of the workspace. Example: "Sales workspace"').nullish(),
});

export const listWorkspacesOutputSchema = z.object({
  workspaces: z.array(WorkspaceSchema).nullish(),
});

export function listWorkspacesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_workspaces',
    description: 'List all workspaces in the Gong account.',
    inputSchema: listWorkspacesInputSchema,
    outputSchema: listWorkspacesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listWorkspacesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/what-the-gong-api-provides
      const response = await platformProxy.get({
        endpoint: '/v2/workspaces',
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'No workspaces found',
        });
      }

      const data = z
        .object({
          workspaces: z
            .array(
              z.object({
                id: z.string(),
                name: z.string().nullish(),
                description: z.string().nullish(),
              }),
            )
            .nullish(),
        })
        .parse(response.data);

      return {
        ...(data.workspaces !== undefined && {
          workspaces:
            data.workspaces === null
              ? null
              : data.workspaces.map(workspace => ({
                  id: workspace.id,
                  ...(workspace.name !== undefined && { name: workspace.name }),
                  ...(workspace.description !== undefined && { description: workspace.description }),
                })),
        }),
      };
    },
  });
}
