// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getMeetingIntegrationStatusInputSchema = z.object({
  emails: z
    .array(z.string().email())
    .max(100)
    .describe('Array of user email addresses to check integration status for. Maximum 100.'),
});

const UserIntegrationStatusSchema = z.object({
  email: z.string().describe('The email address of the meeting organizer.').nullable(),
  exists: z.boolean().describe('Whether the user exists in Gong.').nullable(),
  valid: z.boolean().describe('Whether the integration is connected for the user.').nullable(),
  userFacingError: z.string().nullish().describe('Message explaining why the integration is not connected.'),
  fixUrl: z.string().nullish().describe('A URL to place in the application to fix the problem.'),
  helpUrl: z.string().nullish().describe('A URL to the Gong help center with more information about the error.'),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().describe('A Gong request reference ID for troubleshooting.'),
  users: z.array(UserIntegrationStatusSchema).describe('The integration status for each requested user.').nullable(),
});

export const getMeetingIntegrationStatusOutputSchema = z.object({
  requestId: z.string().describe('A Gong request reference ID for troubleshooting.'),
  users: z.array(UserIntegrationStatusSchema).describe('The integration status for each requested user.').nullable(),
});

export function getMeetingIntegrationStatusTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_meeting_integration_status',
    description: 'Validate the Gong meeting integration status.',
    inputSchema: getMeetingIntegrationStatusInputSchema,
    outputSchema: getMeetingIntegrationStatusOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getMeetingIntegrationStatusOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://help.gong.io/apidocs/validate-gong-meeting-integration-v2meetingsintegrationstatus
        endpoint: '/v2/meetings/integration/status',
        data: {
          emails: input.emails,
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      return {
        requestId: providerResponse.requestId,
        users: providerResponse.users,
      };
    },
  });
}
