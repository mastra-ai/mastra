// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const deleteMeetingInputSchema = z.object({
  meetingId: z
    .string()
    .describe('Gong\'s unique identifier for the meeting (up to 20 digits). Example: "12345678901234567890"'),
  organizerEmail: z
    .string()
    .email()
    .describe('The email address of the user who created the meeting. Example: "api@nango.dev"'),
});

const ProviderResponseSchema = z.object({
  organizerEmail: z.string().nullish(),
});

export const deleteMeetingOutputSchema = z.object({
  organizerEmail: z.string().nullish(),
});

export function deleteMeetingTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_delete_meeting',
    description: 'Delete a Gong meeting (Beta).',
    inputSchema: deleteMeetingInputSchema,
    outputSchema: deleteMeetingOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof deleteMeetingOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      let response;
      try {
        // https://help.gong.io/docs/what-the-gong-api-provides
        response = await platformProxy.delete({
          endpoint: `/v2/meetings/${encodeURIComponent(input.meetingId)}`,
          data: {
            organizerEmail: input.organizerEmail,
          },
          retries: 3,
        });
      } catch (error: unknown) {
        // @allowTryCatch - The Gong Meetings API returns 404 when the meeting does not exist.
        // Treating 404 as success makes the delete action idempotent.
        const status =
          error !== null && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
            ? error.status
            : undefined;
        if (status === 404) {
          return {
            organizerEmail: input.organizerEmail,
          };
        }
        throw error;
      }

      if (response.status === 404) {
        return {
          organizerEmail: input.organizerEmail,
        };
      }

      const providerResponse = ProviderResponseSchema.parse(response.data);

      return {
        ...(providerResponse.organizerEmail !== undefined && { organizerEmail: providerResponse.organizerEmail }),
      };
    },
  });
}
