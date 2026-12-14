// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getUserSettingsHistoryInputSchema = z.object({
  userId: z.string().describe('Gong unique numeric identifier for the user. Example: "7254376376091929519"'),
});

const UserSettingsHistoryItemSchema = z.object({
  setting: z.string().nullish(),
  value: z.boolean().nullish(),
  time: z.string().nullish(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  userSettingsHistory: z.array(UserSettingsHistoryItemSchema).nullish(),
});

export const getUserSettingsHistoryOutputSchema = z.object({
  requestId: z.string().optional(),
  userSettingsHistory: z.array(UserSettingsHistoryItemSchema).nullish(),
});

export function getUserSettingsHistoryTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_user_settings_history',
    description: 'Retrieve the settings change history for a specific Gong user.',
    inputSchema: getUserSettingsHistoryInputSchema,
    outputSchema: getUserSettingsHistoryOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getUserSettingsHistoryOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/docs/what-the-gong-api-provides
        endpoint: `/v2/users/${encodeURIComponent(input.userId)}/settings-history`,
        retries: 3,
      });

      const providerData = ProviderResponseSchema.parse(response.data);

      return {
        ...(providerData.requestId !== undefined && { requestId: providerData.requestId }),
        ...(providerData.userSettingsHistory !== undefined && {
          userSettingsHistory: providerData.userSettingsHistory,
        }),
      };
    },
  });
}
