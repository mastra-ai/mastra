// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const listPermissionProfileUsersInputSchema = z.object({
  profileId: z.string().describe('Permission profile identifier. Example: "12345678901234567890"'),
});

const ProviderUserSchema = z.object({
  id: z.string(),
  fullName: z.string().nullish(),
  emailAddress: z.string().nullish(),
});

export const listPermissionProfileUsersOutputSchema = z.object({
  users: z
    .array(
      z.object({
        id: z.string(),
        fullName: z.string().nullish(),
        emailAddress: z.string().nullish(),
      }),
    )
    .nullable(),
});

export function listPermissionProfileUsersTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_list_permission_profile_users',
    description: 'List all users attached to a specific Gong permission profile',
    inputSchema: listPermissionProfileUsersInputSchema,
    outputSchema: listPermissionProfileUsersOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof listPermissionProfileUsersOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      let response;
      // @allowTryCatch This endpoint is plan-gated and may return 401/404 when the permission profile API is not available on the account.
      try {
        // https://help.gong.io/apidocs/list-all-users-attached-to-a-given-permission-profile-v2permission-profileusers
        response = await platformProxy.get({
          endpoint: '/v2/permission-profile/users',
          params: {
            profileId: input.profileId,
          },
          retries: 3,
        });
      } catch (error) {
        const errorStatus =
          error &&
          typeof error === 'object' &&
          'response' in error &&
          error.response &&
          typeof error.response === 'object' &&
          'status' in error.response &&
          typeof error.response.status === 'number'
            ? error.response.status
            : undefined;
        if (errorStatus === 401 || errorStatus === 404) {
          return {
            users: [],
          };
        }
        throw error;
      }

      const ProviderResponseSchema = z.object({
        requestId: z.string().optional(),
        users: z.array(ProviderUserSchema).nullish(),
      });

      const parsed = ProviderResponseSchema.parse(response.data);

      return {
        users: (parsed.users || []).map(user => ({
          id: user.id,
          ...(user.fullName !== undefined && { fullName: user.fullName }),
          ...(user.emailAddress !== undefined && { emailAddress: user.emailAddress }),
        })),
      };
    },
  });
}
