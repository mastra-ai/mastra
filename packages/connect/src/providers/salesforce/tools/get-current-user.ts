// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import type { PlatformProxy } from '../../../runtime/platform-proxy.js';

export const getCurrentUserInputSchema = z.object({});

const ProviderUserInfoSchema = z.object({
  sub: z.string().optional(),
  user_id: z.string(),
  organization_id: z.string(),
  username: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  given_name: z.string().optional(),
  family_name: z.string().optional(),
  name: z.string().optional(),
  picture: z.string().optional(),
  zoneinfo: z.string().optional(),
  locale: z.string().optional(),
  profile: z.string().optional(),
});

export const getCurrentUserOutputSchema = z.object({
  user_id: z.string().describe('Salesforce user ID. Example: "005x00000012Q9P"'),
  organization_id: z.string().describe('Salesforce organization ID. Example: "00Dx0000000BV7z"'),
  username: z.string().optional().describe('Salesforce username. Example: "admin@company.com"'),
  email: z.string().optional().describe('Email address of the user.'),
  email_verified: z.boolean().optional().describe('Whether the email has been verified.'),
  first_name: z.string().optional().describe('First name of the user.'),
  last_name: z.string().optional().describe('Last name of the user.'),
  display_name: z.string().optional().describe('Display name of the user.'),
  picture: z.string().optional().describe('URL to the user profile picture.'),
  timezone: z.string().optional().describe('User time zone.'),
  locale: z.string().optional().describe('User locale.'),
  profile_url: z.string().optional().describe('URL to the user profile.'),
});

export function getCurrentUserTool(proxy: PlatformProxy) {
  return createTool({
    id: 'salesforce_get_current_user',
    description: 'Retrieve the current Salesforce user and org identity context.',
    inputSchema: getCurrentUserInputSchema,
    outputSchema: getCurrentUserOutputSchema,
    execute: async (input, { requestContext }): Promise<z.infer<typeof getCurrentUserOutputSchema>> => {
      const platformProxy = proxy.withRequestContext(requestContext);
      // https://help.salesforce.com/s/articleView?id=xcloud.remoteaccess_using_userinfo_endpoint.htm
      const response = await platformProxy.get({
        endpoint: '/services/oauth2/userinfo',
        retries: 3,
      });

      if (!response.data) {
        throw new platformProxy.ActionError({
          type: 'not_found',
          message: 'User info not available',
        });
      }

      const userInfo = ProviderUserInfoSchema.parse(response.data);

      return {
        user_id: userInfo.user_id,
        organization_id: userInfo.organization_id,
        ...(userInfo.username !== undefined && { username: userInfo.username }),
        ...(userInfo.email !== undefined && { email: userInfo.email }),
        ...(userInfo.email_verified !== undefined && { email_verified: userInfo.email_verified }),
        ...(userInfo.given_name !== undefined && { first_name: userInfo.given_name }),
        ...(userInfo.family_name !== undefined && { last_name: userInfo.family_name }),
        ...(userInfo.name !== undefined && { display_name: userInfo.name }),
        ...(userInfo.picture !== undefined && { picture: userInfo.picture }),
        ...(userInfo.zoneinfo !== undefined && { timezone: userInfo.zoneinfo }),
        ...(userInfo.locale !== undefined && { locale: userInfo.locale }),
        ...(userInfo.profile !== undefined && { profile_url: userInfo.profile }),
      };
    },
  });
}
