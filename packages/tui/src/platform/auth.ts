import { MastraPlatform } from '@mastra/platform';
import {
  loadCredentials,
  platformApiUrl,
  refreshCredentials,
  refreshingFetch,
  startBrowserLogin,
  verifyToken,
} from '@mastra/platform/auth';
import type { BrowserLogin, Credentials } from '@mastra/platform/auth';

export type { Credentials };

/** Credentials are shared with the `mastra` CLI, so logging in with either signs in both. */
export class PlatformAuth {
  readonly apiUrl = platformApiUrl();

  /** Saved credentials whose token still works, refreshing it when needed. */
  async restore(): Promise<Credentials | null> {
    const creds = await loadCredentials();
    if (!creds) return null;
    if (await verifyToken(creds.token, { apiUrl: this.apiUrl })) return creds;
    return (await refreshCredentials(creds, { apiUrl: this.apiUrl })) ? creds : null;
  }

  /** Starts a browser sign-in; show `url` and await `credentials`. */
  startLogin(): Promise<BrowserLogin> {
    return startBrowserLogin({ apiUrl: this.apiUrl, source: 'mastra-tui' });
  }

  /** Platform client for the signed-in user; refreshes the token whenever it expires mid-session. */
  platform(creds: Credentials): MastraPlatform {
    return new MastraPlatform({
      apiUrl: this.apiUrl,
      accessToken: creds.token,
      organizationId: creds.currentOrgId ?? creds.organizationId,
      fetch: refreshingFetch(creds, { apiUrl: this.apiUrl }),
    });
  }
}
