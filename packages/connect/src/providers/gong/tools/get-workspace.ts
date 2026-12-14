// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getWorkspaceInputSchema = z.object({
  workspaceId: z.string().describe('Gong workspace ID. Example: "7273476131570014205"'),
});

const ProviderWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  description: z.string().nullish(),
});

const ProviderListSchema = z.object({
  requestId: z.string().optional(),
  workspaces: z.array(ProviderWorkspaceSchema).nullable(),
});

export const getWorkspaceOutputSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  description: z.string().nullish(),
});

export function getWorkspaceTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_workspace',
    description: 'Retrieve a single Gong workspace by ID.',
    inputSchema: getWorkspaceInputSchema,
    outputSchema: getWorkspaceOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getWorkspaceOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/docs/list-all-company-workspaces
        endpoint: '/v2/workspaces',
        retries: 3,
      });

      if (!response.data || typeof response.data !== 'object') {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Unexpected response from Gong API',
          workspaceId: input.workspaceId,
        });
      }

      const providerList = ProviderListSchema.parse(response.data);
      const providerWorkspace = (providerList.workspaces ?? []).find(workspace => workspace.id === input.workspaceId);

      if (!providerWorkspace) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'Workspace not found',
          workspaceId: input.workspaceId,
        });
      }

      return {
        id: providerWorkspace.id,
        ...(providerWorkspace.name !== undefined && { name: providerWorkspace.name }),
        ...(providerWorkspace.description !== undefined && { description: providerWorkspace.description }),
      };
    },
  });
}
