import type { ChannelSignIn } from '../account-linking.js';

const DISCORD_AUTHORIZE_URL = 'https://discord.com/oauth2/authorize';
const DISCORD_API_URL = 'https://discord.com/api/v10';
const DISCORD_REQUEST_TIMEOUT_MS = 10_000;

/** User ids are global on Discord and DMs have no server, so every account link has the same scope. */
export const DISCORD_ACCOUNT_SCOPE = 'discord';

/** Sign in with Discord (OAuth2), then ask Discord whose token it is. */
export function discordSignIn({
  applicationId,
  clientSecret,
  redirectBaseUrl,
}: {
  applicationId: string;
  clientSecret: string;
  redirectBaseUrl: string;
}): ChannelSignIn {
  return {
    redirectBaseUrl,
    requireSession: true,
    authorizeUrl: ({ state, redirectUri }) => {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: applicationId,
        scope: 'identify',
        state,
        redirect_uri: redirectUri,
      });
      return `${DISCORD_AUTHORIZE_URL}?${params}`;
    },
    exchangeCode: async ({ code, redirectUri }) => {
      const tokenRes = await fetch(`${DISCORD_API_URL}/oauth2/token`, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: applicationId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
        signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
      });
      if (!tokenRes.ok) return null;
      const { access_token: accessToken } = (await tokenRes.json()) as { access_token?: string };

      const userRes = await fetch(`${DISCORD_API_URL}/users/@me`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
      });
      if (!userRes.ok) return null;
      const user = (await userRes.json()) as { id?: string; username?: string; global_name?: string | null };
      if (!user.id) return null;

      return {
        externalTeamId: DISCORD_ACCOUNT_SCOPE,
        externalUserId: user.id,
        externalUserName: user.global_name ?? user.username,
      };
    },
  };
}
