// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getIntegrationSettingsInputSchema = z.object({});

const IntegrationSettingsSchema = z.object({
  id: z.string().nullish(),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  integrationSettings: IntegrationSettingsSchema.nullish(),
});

export const getIntegrationSettingsOutputSchema = z.object({
  requestId: z.string().optional(),
  integrationSettings: IntegrationSettingsSchema.nullish(),
});

export function getIntegrationSettingsTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_integration_settings',
    description: 'Retrieve Gong integration settings.',
    inputSchema: getIntegrationSettingsInputSchema,
    outputSchema: getIntegrationSettingsOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getIntegrationSettingsOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/docs/what-the-gong-api-provides
        endpoint: '/v2/integration-settings',
        retries: 3,
      });

      const data = ProviderResponseSchema.parse(response.data);

      return {
        ...(data.requestId !== undefined && { requestId: data.requestId }),
        ...(data.integrationSettings !== undefined && { integrationSettings: data.integrationSettings }),
      };
    },
  });
}
