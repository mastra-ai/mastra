import { MastraPlatform } from '@mastra/platform';
import {
  clearCredentials,
  listOrganizations,
  loadCredentials,
  platformApiUrl,
  refreshCredentials,
  refreshingFetch,
  saveCredentials,
  startBrowserLogin,
  verifyToken,
} from '@mastra/platform/auth';
import type { BrowserLogin, Credentials, PlatformOrganization } from '@mastra/platform/auth';

export type { Credentials, PlatformOrganization };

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

  /** Deletes the saved credentials (shared with the `mastra` CLI). */
  logout(): Promise<void> {
    return clearCredentials();
  }

  organizations(creds: Credentials): Promise<PlatformOrganization[]> {
    return listOrganizations(creds.token, { apiUrl: this.apiUrl });
  }

  /** Makes `orgId` the current organization for `creds` and saves it, like `mastra auth orgs switch`. */
  async switchOrganization(creds: Credentials, orgId: string): Promise<void> {
    creds.currentOrgId = orgId;
    await saveCredentials(creds);
  }
}
