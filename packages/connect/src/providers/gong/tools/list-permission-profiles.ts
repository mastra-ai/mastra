// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listPermissionProfilesInputSchema = z.object({
  workspaceId: z.string().describe('Workspace ID. Example: "7273476131570014205"'),
});

const PermissionProfileSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  description: z.string().nullish(),
});

export const listPermissionProfilesOutputSchema = z.object({
  profiles: z.array(PermissionProfileSchema).nullable(),
});

export function listPermissionProfilesTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_permission_profiles',
    description: 'List all permission profiles in a Gong workspace.',
    inputSchema: listPermissionProfilesInputSchema,
    outputSchema: listPermissionProfilesOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listPermissionProfilesOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      let response;
      // @allowTryCatch The permission profiles endpoint is plan-gated and may return 404.
      // We treat 404 as an empty result rather than a hard failure.
      try {
        response = await platformProxy.get({
          // https://help.gong.io/docs/what-the-gong-api-provides
          endpoint: '/v2/all-permission-profiles',
          params: {
            workspaceId: input.workspaceId,
          },
          retries: 3,
        });
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'response' in error &&
          typeof error.response === 'object' &&
          error.response !== null &&
          'status' in error.response &&
          error.response.status === 404
        ) {
          return {
            profiles: [],
          };
        }
        throw error;
      }

      const unknownData = response.data;
      if (typeof unknownData !== 'object' || unknownData === null) {
        throw new platformProxy.ActionError({
          type: 'invalid_response',
          message: 'Expected an object response from Gong API.',
        });
      }

      const profilesArray =
        'profiles' in unknownData && Array.isArray(unknownData.profiles) ? unknownData.profiles : [];

      const profiles: { id: string; name?: string; description?: string | null }[] = [];
      for (const item of profilesArray) {
        if (typeof item !== 'object' || item === null) {
          continue;
        }
        const id = 'id' in item && typeof item.id === 'string' ? item.id : '';
        if (!id) {
          continue;
        }
        profiles.push({
          id,
          ...('name' in item && typeof item.name === 'string' && { name: item.name }),
          ...('description' in item &&
            (typeof item.description === 'string' || item.description === null) && { description: item.description }),
        });
      }

      return {
        profiles,
      };
    },
  });
}
