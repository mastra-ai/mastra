// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const removeCallUsersAccessInputSchema = z.object({
  callId: z.string().describe('Gong\'s unique numeric call ID. Example: "7782342274025937895"'),
  userIds: z.array(z.string()).describe("Array of Gong's unique numeric user IDs to remove access for."),
});

export const removeCallUsersAccessOutputSchema = z.object({
  requestId: z.string().describe('A Gong request reference ID, generated for this request.'),
});

export function removeCallUsersAccessTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_remove_call_users_access',
    description: 'Remove individual user access from specific calls',
    inputSchema: removeCallUsersAccessInputSchema,
    outputSchema: removeCallUsersAccessOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof removeCallUsersAccessOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // @allowTryCatch: The Gong API returns 400 when a call does not exist, which we map to a typed ActionError.
      try {
        const response = await platformProxy.delete({
          // https://help.gong.io/apidocs/remove-specific-individual-users-access-from-calls-v2callsusers-access
          endpoint: '/v2/calls/users-access',
          data: {
            callAccessList: [
              {
                callId: input.callId,
                userIds: input.userIds,
              },
            ],
          },
          retries: 3,
        });

        const providerResponse = z
          .object({
            requestId: z.string(),
          })
          .parse(response.data);

        return {
          requestId: providerResponse.requestId,
        };
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'response' in error &&
          typeof error.response === 'object' &&
          error.response !== null &&
          'status' in error.response &&
          typeof error.response.status === 'number' &&
          error.response.status === 400 &&
          'data' in error.response &&
          typeof error.response.data === 'object' &&
          error.response.data !== null &&
          'errors' in error.response.data &&
          Array.isArray(error.response.data.errors) &&
          error.response.data.errors.includes('Some calls not found')
        ) {
          const data = error.response.data;
          let requestId: string | undefined;
          if ('requestId' in data && typeof data.requestId === 'string') {
            requestId = data.requestId;
          }

          throw new platformProxy.ActionError({
            type: 'call_not_found',
            message: 'One or more calls were not found.',
            callId: input.callId,
            requestId: requestId,
          });
        }

        throw error;
      }
    },
  });
}
