// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getDataForPhoneInputSchema = z.object({
  phoneNumber: z
    .string()
    .regex(
      /^\+[1-9]\d{1,14}$/,
      'Phone number must be in E.164 format: + followed by 2–15 digits. Example: "+15555550100"',
    )
    .describe('The phone number to look up in E.164 format. Example: "+15555550100"'),
});

const ProviderDataSchema = z.object({
  calls: z.array(z.unknown()).nullish(),
  customerData: z.array(z.unknown()).nullish(),
  emailAddresses: z.array(z.unknown()).nullish(),
  emails: z.array(z.unknown()).nullish(),
  matchingPhoneNumbers: z.array(z.unknown()).nullish(),
  meetings: z.array(z.unknown()).nullish(),
  requestId: z.string().nullish(),
  suppliedPhoneNumber: z.string().nullish(),
});

export const getDataForPhoneOutputSchema = z.object({
  calls: z.array(z.unknown()).nullish(),
  customerData: z.array(z.unknown()).nullish(),
  emailAddresses: z.array(z.unknown()).nullish(),
  emails: z.array(z.unknown()).nullish(),
  matchingPhoneNumbers: z.array(z.unknown()).nullish(),
  meetings: z.array(z.unknown()).nullish(),
  requestId: z.string().optional(),
  suppliedPhoneNumber: z.string().nullish(),
});

export function getDataForPhoneTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_data_for_phone',
    description: 'Retrieve all Gong references associated with a specific phone number.',
    inputSchema: getDataForPhoneInputSchema,
    outputSchema: getDataForPhoneOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getDataForPhoneOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const response = await platformProxy.get({
        // https://help.gong.io/docs/what-the-gong-api-provides
        endpoint: '/v2/data-privacy/data-for-phone-number',
        params: {
          phoneNumber: input.phoneNumber,
        },
        retries: 3,
      });

      const providerData = ProviderDataSchema.parse(response.data);

      return {
        ...(providerData.calls != null && { calls: providerData.calls }),
        ...(providerData.customerData != null && { customerData: providerData.customerData }),
        ...(providerData.emailAddresses != null && { emailAddresses: providerData.emailAddresses }),
        ...(providerData.emails != null && { emails: providerData.emails }),
        ...(providerData.matchingPhoneNumbers != null && { matchingPhoneNumbers: providerData.matchingPhoneNumbers }),
        ...(providerData.meetings != null && { meetings: providerData.meetings }),
        ...(providerData.requestId != null && { requestId: providerData.requestId }),
        ...(providerData.suppliedPhoneNumber != null && { suppliedPhoneNumber: providerData.suppliedPhoneNumber }),
      };
    },
  });
}
