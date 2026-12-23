import { startBrowserLogin } from '@mastra/platform/auth';
import type { WorkstationAuth } from '@mastra/workstation';
import { MASTRA_PLATFORM_API_URL } from '../auth/client.js';
import {
  loadCredentials,
  openBrowser as openInBrowser,
  saveCredentials,
  tryRefreshToken,
} from '../auth/credentials.js';
import type { Credentials } from '../auth/credentials.js';

/**
 * The saved login's Platform session for one Workstation run. The SDK keeps the token it was built
 * with for the whole run, so `fetch` puts the session's current token on each request carrying that
 * one. When the Platform refuses it, `fetch` takes a newer token another `mastra` command saved, or
 * refreshes it with the saved refresh token, and sends the request once more; `auth` signs in again
 * in the browser when neither works.
 */
export function workstationSession(
  credentials: Credentials,
  options: { openBrowser?: (url: string) => void } = {},
): { fetch: typeof fetch; auth: WorkstationAuth } {
  const launchToken = credentials.token;
  let session = { token: credentials.token, userId: credentials.user.id };
  /** The refresh in flight, for the session it renews; only requests sent with that session share it. */
  let refreshing: Refresh | undefined;

  /**
   * A token to send again with, after the request sent with `used` was refused; null when only
   * signing in can help. A replacement is only ever for the account the request was sent as.
   */
  const renew = (used: typeof session): Promise<string | null> => {
    if (used !== session) {
      // Refused on a session already replaced: send it again with the replacement, unless
      // someone else signed in since, whose session this request never belonged to.
      return Promise.resolve(session.userId === used.userId ? session.token : null);
    }
    if (refreshing?.for === used) return refreshing.token;
    const abort = new AbortController();
    const entry: Refresh = {
      for: used,
      abort,
      token: (async () => {
        const saved = await loadCredentials();
        // Signed out, or signed in as someone else, since launch: leave that login as it is.
        if (abort.signal.aborted || saved?.user.id !== used.userId) return null;
        let token: string | null = saved.token;
        // Another command refreshed or signed in since; its refresh token replaced ours.
        if (token === used.token) token = await tryRefreshToken(saved, abort.signal);
        // A sign-in while this ran replaced the session: its result is no one's to use now.
        if (abort.signal.aborted) return null;
        if (token && session === used) session = { token, userId: used.userId };
        return token;
      })().finally(() => {
        if (refreshing === entry) refreshing = undefined;
      }),
    };
    refreshing = entry;
    return entry.token;
  };

  const sessionFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    if (request.headers.get('authorization') !== `Bearer ${launchToken}`) return fetch(request);
    // Kept unread, so a refused request with a body can still go again.
    const again = request.clone();
    const used = session;
    const response = await fetch(withToken(request, used.token));
    if (response.status !== 401) return response;
    const token = await renew(used);
    // Signed in as someone else while this was refused: never send it again as them.
    if (!token || session.userId !== used.userId) return response;
    await response.body?.cancel();
    return fetch(withToken(again, token));
  };

  const auth: WorkstationAuth = {
    async signIn(signal) {
      const before = await loadCredentials();
      const login = await startBrowserLogin({
        apiUrl: MASTRA_PLATFORM_API_URL,
        source: 'mastra-cli',
        signal,
        openBrowser: false,
      });
      try {
        if (options.openBrowser) options.openBrowser(login.url);
        else void openInBrowser(login.url);
      } catch {
        // The Workstation shows the address for a browser that didn't open.
      }
      return {
        url: login.url,
        paste: address => login.complete(address),
        done: login.credentials.then(async signedIn => {
          // A refresh still in flight was for the session this sign-in replaces: stop it and let it
          // settle, so it neither hands its token to this session's requests nor leaves its login
          // saved over this one.
          const pending = refreshing;
          refreshing = undefined;
          pending?.abort.abort();
          await pending?.token;
          // The login replaced the saved credentials; keep the organization this person last chose.
          const keepOrg = !!before?.currentOrgId && before.user.id === signedIn.user.id;
          if (keepOrg) signedIn.currentOrgId = before!.currentOrgId;
          await saveCredentials(signedIn);
          session = { token: signedIn.token, userId: signedIn.user.id };
          return {
            id: signedIn.user.id,
            name: signedIn.user.firstName || signedIn.user.email,
            organizationId: signedIn.currentOrgId ?? signedIn.organizationId,
          };
        }),
      };
    },
  };

  return { fetch: sessionFetch, auth };
}

/** A refresh of the session `for`, with its result for the requests that session's refusal held. */
interface Refresh {
  for: { token: string; userId: string };
  abort: AbortController;
  token: Promise<string | null>;
}

function withToken(request: Request, token: string): Request {
  const headers = new Headers(request.headers);
  headers.set('authorization', `Bearer ${token}`);
  return new Request(request, { headers });
}
