// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteDataForEmailInputSchema = z.object({
  emailAddress: z.string().describe('Email address to erase from Gong. Example: "user@example.com"'),
});

const ProviderResponseSchema = z.object({
  requestId: z.string().describe('Async deletion request ID. Example: "123e4567-e89b-12d3-a456-426614174000"'),
});

export const deleteDataForEmailOutputSchema = z.object({
  requestId: z.string().describe('Async deletion request ID. Example: "123e4567-e89b-12d3-a456-426614174000"'),
});

export function deleteDataForEmailTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_delete_data_for_email',
    description: 'Erase all Gong data associated with an email address (GDPR / data privacy).',
    inputSchema: deleteDataForEmailInputSchema,
    outputSchema: deleteDataForEmailOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteDataForEmailOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/what-the-gong-api-provides
      const response = await platformProxy.post({
        endpoint: '/v2/data-privacy/erase-data-for-email-address',
        params: {
          emailAddress: input.emailAddress,
        },
        retries: 3,
      });

      const providerResponse = ProviderResponseSchema.parse(response.data);

      return {
        requestId: providerResponse.requestId,
      };
    },
  });
}
