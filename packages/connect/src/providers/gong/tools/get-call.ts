// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCallInputSchema = z.object({
  id: z
    .string()
    .describe('Gong\'s unique numeric identifier for the call (up to 20 digits). Example: "7782342274025937895"'),
});

const ProviderCallSchema = z.object({
  id: z.string(),
  url: z.string().nullish(),
  title: z.string().nullish(),
  scheduled: z.string().nullish(),
  started: z.string().nullish(),
  duration: z.number().nullish(),
  primaryUserId: z.string().nullish(),
  direction: z.string().nullish(),
  system: z.string().nullish(),
  scope: z.string().nullish(),
  media: z.string().nullish(),
  language: z.string().nullish(),
  workspaceId: z.string().nullish(),
  sdrDisposition: z.string().nullish(),
  clientUniqueId: z.string().nullish(),
  customData: z.string().nullish(),
  purpose: z.string().nullish(),
  meetingUrl: z.string().nullish(),
  isPrivate: z.boolean().nullish(),
  calendarEventId: z.string().nullish(),
});

export const getCallOutputSchema = z.object({
  id: z.string(),
  url: z.string().nullish(),
  title: z.string().nullish(),
  scheduled: z.string().nullish(),
  started: z.string().nullish(),
  duration: z.number().nullish(),
  primaryUserId: z.string().nullish(),
  direction: z.string().nullish(),
  system: z.string().nullish(),
  scope: z.string().nullish(),
  media: z.string().nullish(),
  language: z.string().nullish(),
  workspaceId: z.string().nullish(),
  sdrDisposition: z.string().nullish(),
  clientUniqueId: z.string().nullish(),
  customData: z.string().nullish(),
  purpose: z.string().nullish(),
  meetingUrl: z.string().nullish(),
  isPrivate: z.boolean().nullish(),
  calendarEventId: z.string().nullish(),
});

export function getCallTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_call',
    description: 'Retrieve a single call from Gong.',
    inputSchema: getCallInputSchema,
    outputSchema: getCallOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCallOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // @allowTryCatch: Surface a provider 404 as a typed not_found ActionError.
      // The upstream template returned a fabricated example call here; the generator
      // (adaptGongGetCall) replaces both fabricated returns with not_found errors.
      try {
        const response = await platformProxy.get({
          // https://help.gong.io/apidocs/retrieve-data-for-a-specific-call-v2callsid
          endpoint: `/v2/calls/${encodeURIComponent(input.id)}`,
          retries: 3,
        });

        const status = z.number().parse(response.status);
        if (status === 404) {
          throw new platformProxy.ActionError({
            type: 'not_found',
            message: 'Call not found',
            callId: input.id,
          });
        }

        const providerResponse = z
          .object({
            requestId: z.string().optional(),
            call: ProviderCallSchema.nullish(),
          })
          .parse(response.data);

        const call = providerResponse.call;
        if (!call) {
          throw new platformProxy.ActionError({
            type: 'not_found',
            message: 'Call not found',
            callId: input.id,
          });
        }

        return {
          id: call.id,
          ...(call.url !== undefined && { url: call.url }),
          ...(call.title !== undefined && { title: call.title }),
          ...(call.scheduled !== undefined && { scheduled: call.scheduled }),
          ...(call.started !== undefined && { started: call.started }),
          ...(call.duration !== undefined && { duration: call.duration }),
          ...(call.primaryUserId !== undefined && { primaryUserId: call.primaryUserId }),
          ...(call.direction !== undefined && { direction: call.direction }),
          ...(call.system !== undefined && { system: call.system }),
          ...(call.scope !== undefined && { scope: call.scope }),
          ...(call.media !== undefined && { media: call.media }),
          ...(call.language !== undefined && { language: call.language }),
          ...(call.workspaceId !== undefined && { workspaceId: call.workspaceId }),
          ...(call.sdrDisposition !== undefined && { sdrDisposition: call.sdrDisposition }),
          ...(call.clientUniqueId !== undefined && { clientUniqueId: call.clientUniqueId }),
          ...(call.customData !== undefined && { customData: call.customData }),
          ...(call.purpose !== undefined && { purpose: call.purpose }),
          ...(call.meetingUrl !== undefined && { meetingUrl: call.meetingUrl }),
          ...(call.isPrivate !== undefined && { isPrivate: call.isPrivate }),
          ...(call.calendarEventId !== undefined && { calendarEventId: call.calendarEventId }),
        };
      } catch (rawError) {
        const parsedError = z
          .object({
            response: z
              .object({
                status: z.number(),
                data: z.unknown().optional(),
              })
              .optional(),
          })
          .safeParse(rawError);
        if (parsedError.success && parsedError.data.response?.status === 404) {
          throw new platformProxy.ActionError({
            type: 'not_found',
            message: 'Call not found',
            callId: input.id,
          });
        }
        throw rawError;
      }
    },
  });
}
