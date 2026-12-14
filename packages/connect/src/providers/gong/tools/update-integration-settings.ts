// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const IntegrationTypeSettingSchema = z.object({
  integrationType: z.enum(['EMAIL_COMPOSER', 'ACCOUNT_PAGES', 'DIALER']),
  allowedOrigin: z.string(),
});

export const updateIntegrationSettingsInputSchema = z.object({
  integrationTypeSettings: z
    .array(IntegrationTypeSettingSchema)
    .describe('List of integration type settings to update.'),
});

const ProviderResponseSchema = z.object({
  requestId: z.string(),
  integrationId: z.union([z.string(), z.number()]).optional().describe('Integration ID. Parse as Long or BigInt.'),
});

export const updateIntegrationSettingsOutputSchema = z.object({
  requestId: z.string().describe('Gong request reference ID.'),
  integrationId: z.string().optional().describe('Integration ID to be used in requests to the API.'),
});

export function updateIntegrationSettingsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_update_integration_settings',
    description: 'Update Gong integration settings.',
    inputSchema: updateIntegrationSettingsInputSchema,
    outputSchema: updateIntegrationSettingsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof updateIntegrationSettingsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.post({
        // https://help.gong.io/apidocs/integration-settings-v2integration-settings-1
        endpoint: '/v2/integration-settings',
        data: {
          integrationTypeSettings: input.integrationTypeSettings,
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      return {
        requestId: providerResponse.requestId,
        ...(providerResponse.integrationId !== undefined && {
          integrationId:
            typeof providerResponse.integrationId === 'number'
              ? String(providerResponse.integrationId)
              : providerResponse.integrationId,
        }),
      };
    },
  });
}
