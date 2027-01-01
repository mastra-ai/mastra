import type { ChannelSignIn } from '../account-linking.js';

const SLACK_AUTHORIZE_URL = 'https://slack.com/openid/connect/authorize';
const SLACK_TOKEN_URL = 'https://slack.com/api/openid.connect.token';
const SLACK_TOKEN_TIMEOUT_MS = 10_000;

/**
 * Decode a JWT's payload WITHOUT signature verification. Safe here because the
 * `id_token` arrives directly from Slack's token endpoint over TLS in a
 * confidential-client code exchange — the transport authenticates the issuer,
 * which is the standard OIDC allowance for this flow. `iss`/`aud`/`exp` are
 * still checked by the caller.
 */
function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const payload = jwt.split('.')[1];
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** "Sign in with Slack" (OIDC): Slack itself asserts the (team, user) pair in the id_token. */
export function slackSignIn({
  clientId,
  clientSecret,
  redirectBaseUrl,
  uiOrigin,
}: {
  clientId: string;
  clientSecret: string;
  redirectBaseUrl: string;
  uiOrigin?: string;
}): ChannelSignIn {
  return {
    redirectBaseUrl,
    uiOrigin,
    authorizeUrl: ({ state, redirectUri }) => {
      const params = new URLSearchParams({
        response_type: 'code',
        // `profile` adds display-name claims (user name, team name) to the
        // id_token so Connections can show names instead of ids.
        scope: 'openid profile',
        client_id: clientId,
        state,
        redirect_uri: redirectUri,
      });
      return `${SLACK_AUTHORIZE_URL}?${params.toString()}`;
    },
    exchangeCode: async ({ code, redirectUri }) => {
      // Bound the exchange: without a deadline a slow token endpoint parks the
      // request until the host's own timeout, and this route is reachable
      // by anyone holding a signed state.
      const tokenRes = await fetch(SLACK_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
        signal: AbortSignal.timeout(SLACK_TOKEN_TIMEOUT_MS),
      });
      const token = (await tokenRes.json()) as { ok?: boolean; id_token?: string } | null;
      if (!tokenRes.ok || !token?.ok || typeof token.id_token !== 'string') return null;

      const claims = decodeJwtPayload(token.id_token);
      const teamId = claims?.['https://slack.com/team_id'];
      const slackUserId = claims?.['https://slack.com/user_id'];
      // Display-only claims from the `profile` scope — absent claims just
      // mean the settings list falls back to ids.
      const teamName = claims?.['https://slack.com/team_name'];
      const userName = claims?.name;
      // `exp` is seconds since the epoch. A missing or past `exp` means the
      // assertion is not currently valid, so it cannot bind an account.
      const expiresAt = typeof claims?.exp === 'number' ? claims.exp * 1000 : null;
      if (
        !claims ||
        claims.iss !== 'https://slack.com' ||
        claims.aud !== clientId ||
        expiresAt === null ||
        expiresAt <= Date.now() ||
        typeof teamId !== 'string' ||
        typeof slackUserId !== 'string'
      ) {
        return null;
      }
      return {
        externalTeamId: teamId,
        externalUserId: slackUserId,
        externalTeamName: typeof teamName === 'string' ? teamName : undefined,
        externalUserName: typeof userName === 'string' ? userName : undefined,
      };
    },
  };
}
