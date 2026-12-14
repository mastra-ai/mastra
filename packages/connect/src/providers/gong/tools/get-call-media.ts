// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCallMediaInputSchema = z.object({
  callId: z.string().describe('Gong call ID. Example: "1234567890"'),
});

const ProviderCallSchema = z
  .object({
    metaData: z
      .object({
        id: z.string().optional(),
      })
      .passthrough()
      .nullable(),
    media: z
      .object({
        audioUrl: z.string().nullish(),
        videoUrl: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const ProviderResponseSchema = z.object({
  requestId: z.string().optional(),
  calls: z.array(ProviderCallSchema).nullish(),
});

export const getCallMediaOutputSchema = z.object({
  audioUrl: z.string().nullish().describe('Signed URL for the audio recording. Valid for 8 hours.'),
  videoUrl: z.string().nullish().describe('Signed URL for the video recording. Valid for 8 hours.'),
});

export function getCallMediaTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_get_call_media',
    description: 'Retrieve the media download URL for a Gong call recording',
    inputSchema: getCallMediaInputSchema,
    outputSchema: getCallMediaOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCallMediaOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.gong.io/docs/what-the-gong-api-provides
      // @allowTryCatch - Gong returns 404 with 'No calls found' when the callId does not exist.
      // This is a valid empty result, not an error, so we catch it and return an empty object.
      try {
        const response = await platformProxy.post({
          // https://gong.app.gong.io/settings/api/documentation
          endpoint: '/v2/calls/extensive',
          data: {
            contentSelector: {
              exposedFields: {
                media: true,
              },
            },
            filter: {
              callIds: [input.callId],
            },
          },
          retries: 3,
        });

        const providerResponse = ProviderResponseSchema.parse(response.data);

        const call = providerResponse.calls?.[0];
        if (!call) {
          return {};
        }

        const media = call.media;

        return {
          ...(media?.audioUrl !== undefined && { audioUrl: media.audioUrl }),
          ...(media?.videoUrl !== undefined && { videoUrl: media.videoUrl }),
        };
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
          return {};
        }

        throw error;
      }
    },
  });
}
