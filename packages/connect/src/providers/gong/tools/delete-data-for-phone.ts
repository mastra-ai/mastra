// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteDataForPhoneInputSchema = z.object({
  phoneNumber: z.string().describe('Phone number to erase data for. Example: "+15550000001"'),
});

const ProviderResponseSchema = z.object({
  requestId: z.string(),
});

export const deleteDataForPhoneOutputSchema = z.object({
  requestId: z.string().describe('Async deletion request ID'),
});

export function deleteDataForPhoneTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_delete_data_for_phone',
    description: 'Erase all Gong data associated with a phone number (GDPR / data privacy)',
    inputSchema: deleteDataForPhoneInputSchema,
    outputSchema: deleteDataForPhoneOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteDataForPhoneOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/what-the-gong-api-provides
      const response = await platformProxy.post({
        endpoint: '/v2/data-privacy/erase-data-for-phone-number',
        params: {
          phoneNumber: input.phoneNumber,
        },
        retries: 10,
      });

      const providerData = ProviderResponseSchema.parse(response.data);

      return {
        requestId: providerData.requestId,
      };
    },
  });
}
