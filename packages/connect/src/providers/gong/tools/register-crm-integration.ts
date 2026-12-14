// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const AxiosErrorSchema = z.object({
  response: z.object({ status: z.number(), data: z.unknown().optional() }).optional(),
  status: z.number().optional(),
});

export const registerCrmIntegrationInputSchema = z.object({
  ownerEmail: z.string().email(),
  name: z.string().min(1),
});

export const registerCrmIntegrationOutputSchema = z.object({
  requestId: z.string(),
  integrationId: z.string(),
});

export function registerCrmIntegrationTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_register_crm_integration',
    description: 'Register a generic CRM integration with Gong',
    inputSchema: registerCrmIntegrationInputSchema,
    outputSchema: registerCrmIntegrationOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof registerCrmIntegrationOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/apidocs/register-a-generic-crm-integration-v2crmintegrations-1
      const handleConflict = async (requestId: string) => {
        // https://help.gong.io/apidocs/get-generic-crm-integration-details-v2crmintegrations
        const getResponse = await platformProxy.get({
          endpoint: '/v2/crm/integrations',
          retries: 3,
        });
        const getData = getResponse.data;
        if (
          typeof getData !== 'object' ||
          getData === null ||
          !('integrations' in getData) ||
          !Array.isArray(getData.integrations) ||
          getData.integrations.length === 0
        ) {
          throw new platformProxy.ActionError({
            message: 'An active CRM integration already exists, but details could not be retrieved',
          });
        }

        const existingIntegration = getData.integrations[0];
        if (typeof existingIntegration !== 'object' || existingIntegration === null) {
          throw new platformProxy.ActionError({
            message: 'An active CRM integration already exists, but details could not be retrieved',
          });
        }

        const existingIntegrationId =
          'integrationId' in existingIntegration ? String(existingIntegration.integrationId) : '';

        return {
          requestId: requestId,
          integrationId: existingIntegrationId,
        };
      };

      // @allowTryCatch: The real Nango SDK throws on 409 errors. In that case,
      // fetch the existing integration so the action is idempotent.
      try {
        const response = await platformProxy.put({
          endpoint: '/v2/crm/integrations',
          data: {
            ownerEmail: input.ownerEmail,
            name: input.name,
          },
          retries: 3,
        });

        const data = response.data;
        if (typeof data !== 'object' || data === null) {
          throw new platformProxy.ActionError({
            message: 'Invalid response from Gong API',
          });
        }

        if (Array.isArray(data.errors)) {
          const requestId = 'requestId' in data ? String(data.requestId) : 'unknown';
          return await handleConflict(requestId);
        }

        const parsed = registerCrmIntegrationOutputSchema.safeParse({
          requestId: data.requestId,
          integrationId: String(data.integrationId),
        });

        if (!parsed.success) {
          throw new platformProxy.ActionError({
            message: 'Unexpected response shape from Gong API',
            details: parsed.error.issues,
          });
        }

        return parsed.data;
      } catch (error) {
        // The real Nango SDK throws on 409 errors. In that case,
        // fetch the existing integration so the action is idempotent.
        const parsedErr = AxiosErrorSchema.safeParse(error);
        const errStatus = parsedErr.success ? (parsedErr.data.response?.status ?? parsedErr.data.status ?? null) : null;

        if (errStatus !== 409) {
          throw error;
        }

        const respData = parsedErr.success ? parsedErr.data.response?.data : null;
        const requestId =
          typeof respData === 'object' && respData !== null && 'requestId' in respData
            ? String(respData['requestId'])
            : 'unknown';

        return await handleConflict(requestId);
      }
    },
  });
}
