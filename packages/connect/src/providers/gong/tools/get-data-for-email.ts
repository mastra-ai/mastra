// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const EmailMessageSchema = z.object({
  from: z.string().nullish(),
  id: z.string().nullish(),
  sentTime: z.string().nullish(),
  mailbox: z.string().nullish(),
  messageHash: z.string().nullish(),
});

const ExternalSystemObjectSchema = z.object({
  objectType: z.string().nullish(),
  externalId: z.string().nullish(),
});

const ExternalSystemSchema = z.object({
  system: z.string().nullish(),
  objects: z.array(ExternalSystemObjectSchema).nullish(),
});

const CallReferenceSchema = z.object({
  id: z.string().optional(),
  status: z.string().nullish(),
  externalSystems: z.array(ExternalSystemSchema).nullish(),
});

const MeetingSchema = z.object({
  id: z.string().optional(),
});

const ContextFieldSchema = z.object({
  name: z.string().nullish(),
  value: z.unknown().nullish(),
});

const CustomerDataObjectSchema = z.object({
  id: z.string().optional(),
  objectType: z.string().nullish(),
  externalId: z.string().nullish(),
  mirrorId: z.string().nullish(),
  fields: z.array(ContextFieldSchema).nullish(),
});

const CustomerDataSchema = z.object({
  system: z.string().nullish(),
  objects: z.array(CustomerDataObjectSchema).nullish(),
});

const CustomerEngagementSchema = z.object({
  eventType: z.string().nullish(),
  timestamp: z.string().nullish(),
  contentId: z.string().nullish(),
  contentUrl: z.string().nullish(),
  reportingSystem: z.string().nullish(),
  eventName: z.string().nullish(),
  sourceEventId: z.string().nullish(),
});

export const getDataForEmailOutputSchema = z.object({
  requestId: z.string().optional(),
  emails: z.array(EmailMessageSchema).nullish(),
  calls: z.array(CallReferenceSchema).nullish(),
  meetings: z.array(MeetingSchema).nullish(),
  customerData: z.array(CustomerDataSchema).nullish(),
  customerEngagement: z.array(CustomerEngagementSchema).nullish(),
});

export const getDataForEmailInputSchema = z.object({
  emailAddress: z.string().describe('The email address to look up. Example: "user@example.com"'),
});

export function getDataForEmailTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_data_for_email',
    description: 'Retrieve all Gong references associated with a specific email address.',
    inputSchema: getDataForEmailInputSchema,
    outputSchema: getDataForEmailOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getDataForEmailOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/apidocs/retrieve-all-references-to-an-email-address-v2data-privacydata-for-email-address.md
      const response = await platformProxy.get({
        endpoint: '/v2/data-privacy/data-for-email-address',
        params: {
          emailAddress: input.emailAddress,
        },
        retries: 3,
      });

      const providerResponse = getDataForEmailOutputSchema.parse(response.data);

      return {
        ...(providerResponse.requestId !== undefined && { requestId: providerResponse.requestId }),
        ...(providerResponse.emails !== undefined && { emails: providerResponse.emails }),
        ...(providerResponse.calls !== undefined && { calls: providerResponse.calls }),
        ...(providerResponse.meetings !== undefined && { meetings: providerResponse.meetings }),
        ...(providerResponse.customerData !== undefined && { customerData: providerResponse.customerData }),
        ...(providerResponse.customerEngagement !== undefined && {
          customerEngagement: providerResponse.customerEngagement,
        }),
      };
    },
  });
}
