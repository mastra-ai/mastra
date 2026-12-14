// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

const MeetingInviteeSchema = z.object({
  email: z.string().email(),
  displayName: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
});

export const createMeetingInputSchema = z.object({
  title: z.string().optional().describe('Title of the meeting.'),
  startTime: z.string().describe('The meeting start time in ISO-8601 format.'),
  endTime: z.string().describe('The meeting end time in ISO-8601 format.'),
  organizerEmail: z.string().email().describe('The email address of the user creating the meeting.'),
  externalId: z.string().optional().describe('The ID as it is formed on the external system.'),
  invitees: z.array(MeetingInviteeSchema).describe('A list of invitees to the event (not including the organizer).'),
});

const MeetingInviteeResponseSchema = z.object({
  email: z.string().email().nullable(),
  displayName: z.string().nullish(),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
});

export const createMeetingOutputSchema = z.object({
  requestId: z.string().describe('A Gong request reference Id.'),
  meetingId: z.string().describe("Gong's unique identifier for the meeting."),
  meetingUrl: z.string().describe('The Gong URL of the meeting.').nullable(),
  additionalInvitees: z.array(MeetingInviteeResponseSchema).nullish().describe('Attendees added to the invitation.'),
});

export function createMeetingTool(proxy: PlatformProxy) {
  return createTool({
    id: 'gong_create_meeting',
    description: 'Create a new Gong meeting (Beta).',
    inputSchema: createMeetingInputSchema,
    outputSchema: createMeetingOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof createMeetingOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      const data: Record<string, unknown> = {
        startTime: input.startTime,
        endTime: input.endTime,
        organizerEmail: input.organizerEmail,
        invitees: input.invitees,
      };
      if (input.title !== undefined) {
        data['title'] = input.title;
      }
      if (input.externalId !== undefined) {
        data['externalId'] = input.externalId;
      }

      let response;
      // @allowTryCatch: The Gong API may return 409 for account configuration issues
      // (e.g. consent page not enabled). We need to inspect the status code and
      // response body, so we catch the axios error and recover.
      try {
        response = await platformProxy.post({
          // https://help.gong.io/apidocs/create-a-new-gong-meeting-v2meetings
          endpoint: '/v2/meetings',
          data,
          retries: 3,
        });
      } catch (rawError: unknown) {
        if (
          typeof rawError === 'object' &&
          rawError !== null &&
          'response' in rawError &&
          typeof rawError.response === 'object' &&
          rawError.response !== null &&
          'status' in rawError.response &&
          rawError.response.status === 409 &&
          'data' in rawError.response
        ) {
          const errorBody = z
            .object({
              requestId: z.string().optional(),
              errors: z.array(z.string()).optional(),
            })
            .safeParse(rawError.response.data);
          throw new platformProxy.ActionError({
            type: 'account_configuration_error',
            message: errorBody.data?.errors?.[0] ?? 'Consent page is not enabled in your company.',
          });
        }
        throw rawError;
      }

      if (response.status === 409) {
        const errorBody = z
          .object({
            requestId: z.string().optional(),
            errors: z.array(z.string()).optional(),
          })
          .safeParse(response.data);
        throw new platformProxy.ActionError({
          type: 'account_configuration_error',
          message: errorBody.data?.errors?.[0] ?? 'Consent page is not enabled in your company.',
        });
      }

      if (response.status !== 200) {
        const errorBody = z
          .object({
            requestId: z.string().optional(),
            errors: z.array(z.string()).optional(),
          })
          .safeParse(response.data);
        throw new platformProxy.ActionError({
          type: 'api_error',
          message: errorBody.data?.errors?.[0] ?? 'An unexpected error occurred while creating the meeting.',
          requestId: errorBody.data?.requestId,
        });
      }

      const providerResponse = createMeetingOutputSchema.parse(response.data);
      return providerResponse;
    },
  });
}
