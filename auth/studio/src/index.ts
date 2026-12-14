import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  IOrganizationsProvider,
  ISSOProvider,
  ISessionProvider,
  IUserProvider,
  MastraAuthRequest,
  Session,
  SSOCallbackResult,
  SSOLoginConfig,
} from '@internal/auth';
import { getRequestHeader, getWebRequest } from '@internal/auth';
import type { EEUser, IRBACProvider, RoleMapping } from '@internal/auth/ee';
import { resolvePermissionsFromMapping, matchesPermission } from '@internal/auth/ee';
import { MastraAuthProvider } from '@internal/auth/provider';
import type { MastraAuthProviderOptions } from '@internal/auth/provider';

export interface StudioApiKey {
  id: string;
  scope: {
    projects?: '*' | string[];
    permissions: string[];
  } | null;
}

export interface StudioUser extends EEUser {
  id: string;
  email?: string;
  name?: string;
  avatarUrl?: string;
  organizationId?: string;
  role?: string;
  permissions?: string[];
  apiKey?: StudioApiKey;
  /** All organization IDs the user is a member of (for cross-org access checks) */
  memberOrgIds?: string[];
}

export interface MastraAuthStudioOptions extends MastraAuthProviderOptions<StudioUser> {
  /** Base URL of the Mastra shared API (e.g., https://api.mastra.ai/v1) */
  sharedApiUrl?: string;
  /**
   * Organization ID that owns this deployed instance. Members are served in
   * this org whatever org their session is on; non-members are rejected.
   *
   * Resolved in order: this option → `MASTRA_ORGANIZATION_ID` env var →
   * `organizationId` field in `.mastra-project.json` in the current working
   * directory (written by the CLI when the project is linked to an org).
   */
  organizationId?: string;
  /**
   * This deployment's project, never a caller-supplied header. Project-scoped
   * keys require a matching ID. Resolved from this option, `MASTRA_PROJECT_ID`,
   * then `projectId` in `.mastra-project.json` in the current directory.
   */
  projectId?: string;
  /**
   * Explicit cookie domain for the session cookie (e.g. '.example.com').
   *
   * Unset by default, and you almost certainly want it unset: the session
   * cookie is then **host-only** — `__Host-wos-session` (`Secure`, `Path=/`, no
   * `Domain`) on secure deployments — so the browser never presents it to any
   * other host. A `Domain` shares the account-scoped session with every host
   * under that domain; only set it when every such host is trusted. A domain
   * cookie cannot use the `__Host-` prefix, so it is issued as `wos-session`.
   *
   * The `MASTRA_COOKIE_DOMAIN` environment variable is **not** used as a
   * `Domain`: older releases did, and the platform injected a shared parent
   * domain through it. It now only marks the deployment as secure (unless it is
   * a `localhost` host) and names a domain whose legacy cookie is expired.
   */
  cookieDomain?: string;
  /**
   * Extra domains whose legacy `wos-session` cookie is expired whenever this
   * provider writes or clears the session cookie (sign-in, refresh, sign-out).
   * Merged with the comma-separated `MASTRA_LEGACY_COOKIE_DOMAINS` env var.
   */
  legacyCookieDomains?: string[];
  /**
   * Force the secure (`__Host-`) cookie on or off. Defaults to on when the
   * deployment looks like a production one (`MASTRA_COOKIE_DOMAIN` set to a
   * non-localhost host, or an explicit `sharedApiUrl` on `mastra.ai`) and off
   * otherwise, so plain-http `localhost` dev keeps an unprefixed, host-only
   * `wos-session` cookie that browsers accept without HTTPS.
   */
  secureCookies?: boolean;
  /**
   * Lifetime of the session cookie (and Session.expiresAt) in seconds.
   * Should match the identity provider's maximum session length.
   * Can also be set via MASTRA_SESSION_MAX_AGE environment variable.
   * Defaults to 14 days.
   */
  sessionMaxAgeSeconds?: number;
}

const DEFAULT_SESSION_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;

/** How often the cached member list is checked for updates (renames, new avatars). */
const MEMBER_DIRECTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * Minimum gap between member list fetches. A user ID the list doesn't know
 * (a former member, an API key) triggers a refresh; this keeps repeated
 * lookups of such IDs from fetching the list on every request.
 */
const MEMBER_DIRECTORY_MIN_REFRESH_INTERVAL_MS = 60_000;
/** After a failed fetch, access lookups fail without asking the shared API again for this long. */
const MEMBER_DIRECTORY_FAILURE_BACKOFF_MS = 10_000;
const MEMBER_DIRECTORY_PAGE_LIMIT = 100;
/** Guards against a shared API that keeps returning a cursor. */
const MEMBER_DIRECTORY_MAX_PAGES = 100;

interface MemberDirectory {
  users: Map<string, StudioUser>;
  fetchedAt: number;
}

interface MemberListPage {
  members: Array<{
    userId: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    profilePictureUrl: string | null;
    role: string | null;
  }>;
  nextCursor?: string | null;
}

/**
 * Name of the sealed session cookie on the shared API. Used for server-to-server
 * calls to the shared API, and as the unprefixed (legacy / insecure-dev /
 * explicit-domain) browser cookie name.
 */
const COOKIE_NAME = 'wos-session';

/** Host-only browser session cookie used on secure deployments. */
export const HOST_SESSION_COOKIE_NAME = '__Host-wos-session';
/** Unprefixed session cookie name earlier releases issued (often with a shared parent `Domain`). */
export const LEGACY_SESSION_COOKIE_NAME = COOKIE_NAME;

/** A `Domain` attribute value we are willing to emit in a clearing cookie. */
function normalizeCookieDomain(value: string | undefined | null): string | undefined {
  const domain = value?.trim().toLowerCase();
  if (!domain) return undefined;
  if (!/^\.?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(domain)) return undefined;
  return domain;
}

function isLocalhostDomain(domain: string): boolean {
  const bare = domain.replace(/^\./, '');
  return bare === 'localhost' || bare.endsWith('.localhost') || /^[\d.]+$/.test(bare);
}

const PROJECT_CONFIG_FILE = '.mastra-project.json';

/**
 * Read `organizationId` from a project's `.mastra-project.json` in the current
 * working directory. Used as a last-resort fallback when neither the constructor
 * option nor `MASTRA_ORGANIZATION_ID` is set — the file is written by the CLI
 * when a project is linked to a platform organization, so `mastra dev` /
 * `mastra studio` should honor it locally without requiring the user to also
 * export the env var. Failures (missing file, malformed JSON, unexpected shape)
 * are swallowed silently: this is a best-effort fallback, not a hard dependency.
 */
function readProjectConfigId(field: 'organizationId' | 'projectId'): string | undefined {
  try {
    const raw = readFileSync(join(process.cwd(), PROJECT_CONFIG_FILE), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && field in parsed) {
      const value = (parsed as Record<string, unknown>)[field];
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  } catch {
    // no-op: file missing, unreadable, or malformed — fall back to no org id
  }
  return undefined;
}

/**
 * Upper bound for shared-API verification fetches. Matches the platform API
 * client's request budget: a slow shared API must fail a single request in
 * bounded time instead of hanging every authenticated endpoint behind it.
 */
const VERIFY_FETCH_TIMEOUT_MS = 15_000;

/**
 * How long a successful credential verification may be reused without
 * re-contacting the shared API. Bounds revocation lag: a signed-out or
 * revoked session can be honored for at most this long.
 */
const VERIFY_CACHE_TTL_MS = 30_000;
const KEY_FAILURE_CACHE_TTL_MS = 5_000;

function isStudioApiKey(value: unknown): value is StudioApiKey {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string' || !('scope' in value)) {
    return false;
  }
  const scope = value.scope;
  if (scope === null) return true;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return false;
  if (
    'projects' in scope &&
    scope.projects !== '*' &&
    (!Array.isArray(scope.projects) || !scope.projects.every(project => typeof project === 'string'))
  )
    return false;
  if (
    !('permissions' in scope) ||
    !Array.isArray(scope.permissions) ||
    !scope.permissions.every(permission => typeof permission === 'string')
  )
    return false;
  return true;
}

interface SessionVerification {
  user: StudioUser | null;
  rotatedCookie: string | null;
}

/**
 * Auth provider for Mastra Studio deployed instances.
 *
 * Proxies all authentication through the shared API, keeping the
 * WorkOS API key safely in the shared API. Deployed instances only
 * need the shared API URL — no secrets required.
 *
 * The shared API's sealed session cookie (`wos-session`) is set with
 * `Domain=.mastra.ai` in production, so it's included in requests
 * to deployed instances and can be forwarded for validation.
 */
export class MastraAuthStudio
  extends MastraAuthProvider<StudioUser>
  implements ISSOProvider<StudioUser>, ISessionProvider<Session>, IUserProvider<StudioUser>, IOrganizationsProvider
{
  readonly isMastraCloudAuth = true;

  private sharedApiUrl: string;
  private organizationId: string | undefined;
  private projectId: string | undefined;
  private useProductionCookies: boolean;

  /** The organization this deployment is pinned to: only its members can sign in. */
  get pinnedOrganizationId(): string | undefined {
    return this.organizationId;
  }
  private cookieDomain: string | undefined;
  /** Browser cookie name this provider issues. */
  private sessionCookieName: string;
  /** `Set-Cookie` values expiring legacy copies of the session cookie. */
  private legacyClearCookies: string[];
  private sessionMaxAgeSeconds: number;
  /**
   * `userId → sealed session cookie` cache. The `IOrganizationsProvider`
   * interface only hands us a `userId`, but the shared API's org endpoints are
   * cookie-authenticated — so we remember the cookie last seen for a user
   * inside `verifySessionCookie` and reuse it here. Kept small: bounded to
   * the last 1000 users, LRU-evicted on insert.
   */
  private userSessionCookies = new Map<string, string>();
  private readonly maxCachedSessions = 1000;

  /**
   * Short-TTL credential cache, keyed by a sha256 digest, never raw secrets.
   * Successful verifications last 30s; only sk_ failures are cached (5s).
   * Session-cookie behavior is unchanged. Bounded and insert-order evicted.
   */
  private verifiedCredentials = new Map<string, { user: StudioUser | null; expiresAt: number }>();
  private readonly maxCachedVerifications = 1000;

  /**
   * In-flight `ensureOrganization` promises keyed by userId. Concurrent calls
   * for the same brand-new user (multiple tabs, parallel requests) would
   * otherwise all see "no org" from `GET /auth/me` and each fire
   * `POST /auth/orgs`, creating duplicate personal organizations. The first
   * caller's promise is reused by every follower until it settles.
   */
  private organizationBootstrapInFlight = new Map<string, Promise<string | undefined>>();

  private sessionVerificationsInFlight = new Map<string, Promise<SessionVerification>>();

  /**
   * Per-request response headers to forward to the browser — specifically a
   * rotated `wos-session` `Set-Cookie` returned by the shared API when the
   * platform `sessionAuth` middleware transparently refreshes an expired
   * access token. Without this, the browser's sealed cookie would never
   * rotate: platform would succeed server-to-server by refreshing on every
   * request, but the next refresh would hit `invalid_grant` once WorkOS
   * invalidated the previous refresh token.
   *
   * Keyed by the underlying `Request` (via `getWebRequest`) so we don't retain
   * requests after the response is written.
   */
  private pendingResponseHeaders = new WeakMap<Request, Record<string, string>>();

  /** The request's current sealed cookie once a shared API call renewed it: the inbound one's refresh token is spent. */
  private renewedSessionCookies = new WeakMap<Request, string>();

  private platformCredentials: string[];
  private memberDirectory: MemberDirectory | null = null;
  private memberDirectoryRefresh: Promise<MemberDirectory | null> | null = null;
  private memberDirectoryFetchStartedAt: number | undefined;
  private memberDirectoryFailureReported = false;
  private memberDirectoryFailedAt: number | undefined;

  constructor(options?: MastraAuthStudioOptions) {
    super({ name: 'mastra-studio', ...options });
    const explicitSharedApiUrl = options?.sharedApiUrl || process.env.MASTRA_SHARED_API_URL;
    this.sharedApiUrl = explicitSharedApiUrl || 'https://platform.mastra.ai/v1';
    // Prefer explicit config, then env, then `.mastra-project.json` in cwd. The
    // project-config fallback covers local dev (`pnpm mastra dev`) where the
    // env var typically isn't exported but the project is linked to an org.
    this.organizationId =
      options?.organizationId || process.env.MASTRA_ORGANIZATION_ID || readProjectConfigId('organizationId');
    this.projectId = options?.projectId || process.env.MASTRA_PROJECT_ID || readProjectConfigId('projectId');
    // getUser/getUsers get no request to forward, so listing members uses the
    // deployment's own platform credentials. A refused one is skipped for the next.
    this.platformCredentials = [
      ...new Set(
        [process.env.MASTRA_PLATFORM_ACCESS_TOKEN, process.env.MASTRA_PLATFORM_SECRET_KEY]
          .map(credential => credential?.trim())
          .filter((credential): credential is string => !!credential),
      ),
    ];

    // Strip trailing slash
    if (this.sharedApiUrl.endsWith('/')) {
      this.sharedApiUrl = this.sharedApiUrl.slice(0, -1);
    }

    // Only an explicit option scopes the cookie to a Domain. MASTRA_COOKIE_DOMAIN
    // used to, and the platform injected a shared parent domain through it,
    // which sent every user's session to every tenant deployment on that domain.
    this.cookieDomain = normalizeCookieDomain(options?.cookieDomain);
    const envCookieDomain = normalizeCookieDomain(process.env.MASTRA_COOKIE_DOMAIN);

    const envMaxAge = Number(process.env.MASTRA_SESSION_MAX_AGE);
    const maxAge = options?.sessionMaxAgeSeconds ?? (envMaxAge > 0 ? envMaxAge : undefined);
    this.sessionMaxAgeSeconds =
      maxAge && Number.isFinite(maxAge) && maxAge > 0 ? Math.floor(maxAge) : DEFAULT_SESSION_MAX_AGE_SECONDS;

    // Hostname-based detection avoids false positives (e.g. api.mastra.ai.evil.com).
    // The built-in platform.mastra.ai fallback doesn't count — a localhost
    // studio using the default must keep working over plain http.
    let autoDetectMastraAi = false;
    if (explicitSharedApiUrl) {
      try {
        const hostname = new URL(this.sharedApiUrl).hostname.toLowerCase();
        autoDetectMastraAi = hostname === 'mastra.ai' || hostname.endsWith('.mastra.ai');
      } catch {
        autoDetectMastraAi = false;
      }
    }
    this.useProductionCookies =
      options?.secureCookies ??
      (!!(this.cookieDomain && !isLocalhostDomain(this.cookieDomain)) ||
        !!(envCookieDomain && !isLocalhostDomain(envCookieDomain)) ||
        autoDetectMastraAi);

    // `__Host-` requires Secure, Path=/ and no Domain; browsers reject it otherwise.
    this.sessionCookieName =
      this.useProductionCookies && !this.cookieDomain ? HOST_SESSION_COOKIE_NAME : LEGACY_SESSION_COOKIE_NAME;

    // Legacy copies to expire: every domain an earlier release could have
    // stamped on `wos-session` here (MASTRA_COOKIE_DOMAIN, the old `.mastra.ai`
    // auto-detect default, and the platform-supplied list), plus the host-only
    // `wos-session` when the live cookie is now `__Host-wos-session`. A browser
    // only deletes a cookie whose (name, Domain, Path) all match.
    const legacyDomains = new Set<string>();
    const addLegacyDomain = (value: string | undefined | null) => {
      const domain = normalizeCookieDomain(value);
      if (domain && domain !== this.cookieDomain) legacyDomains.add(domain);
    };
    addLegacyDomain(envCookieDomain);
    if (autoDetectMastraAi) addLegacyDomain('.mastra.ai');
    for (const value of (process.env.MASTRA_LEGACY_COOKIE_DOMAINS ?? '').split(',')) addLegacyDomain(value);
    for (const value of options?.legacyCookieDomains ?? []) addLegacyDomain(value);
    const clearAttributes = ['HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
    if (this.useProductionCookies) clearAttributes.push('Secure');
    this.legacyClearCookies = [];
    if (this.sessionCookieName !== LEGACY_SESSION_COOKIE_NAME || this.cookieDomain) {
      this.legacyClearCookies.push([`${LEGACY_SESSION_COOKIE_NAME}=`, ...clearAttributes].join('; '));
    }
    for (const domain of legacyDomains) {
      this.legacyClearCookies.push(
        [`${LEGACY_SESSION_COOKIE_NAME}=`, ...clearAttributes, `Domain=${domain}`].join('; '),
      );
    }

    if (options) {
      this.registerOptions(options);
    }
  }

  // ---------------------------------------------------------------------------
  // MastraAuthProvider abstract methods
  // ---------------------------------------------------------------------------

  /**
   * Authenticate an incoming request by forwarding the sealed session cookie
   * to the shared API's /auth/me endpoint, or a Bearer token to /auth/verify.
   */
  async authenticateToken(token: string, request: MastraAuthRequest): Promise<StudioUser | null> {
    let user: StudioUser | null = null;

    // Try sealed session cookie first (browser flow)
    const cookieHeader = getRequestHeader(request, 'Cookie');
    const sessionCookie = this.readSessionCookie(cookieHeader);

    if (sessionCookie) {
      user = await this.verifySessionCookie(sessionCookie.value, request);
      if (user && sessionCookie.legacy) this.queueSessionCookieMigration(request, sessionCookie.value);
    }

    // Fall back to Bearer token (CLI / API token flow)
    if (!user && token) {
      user = await this.verifyBearerToken(token);
    }

    if (!user) return null;

    // Org-scoping: if this instance belongs to a specific org, reject users not a member of that org
    // Check memberOrgIds (all orgs user belongs to) rather than organizationId (current org)
    if (this.organizationId && !user.memberOrgIds?.includes(this.organizationId)) {
      return null;
    }

    return user;
  }

  authorizeUser(user: StudioUser): boolean {
    return !!user?.id;
  }

  // ---------------------------------------------------------------------------
  // ISSOProvider
  // ---------------------------------------------------------------------------

  getLoginUrl(redirectUri: string, state: string): string {
    // Extract the post-login redirect from state (format: uuid|encodedPostLoginRedirect)
    let postLoginRedirect = '/';
    if (state) {
      const pipeIndex = state.indexOf('|');
      if (pipeIndex !== -1) {
        try {
          postLoginRedirect = decodeURIComponent(state.slice(pipeIndex + 1));
        } catch {
          // ignore decode errors
        }
      }
    }

    const params = new URLSearchParams({
      product: 'deploy',
      redirect_uri: redirectUri,
      post_login_redirect: postLoginRedirect,
      // Force re-authentication so AuthKit always shows the account picker
      prompt: 'login',
      ...(this.organizationId ? { organization_id: this.organizationId } : {}),
    });

    return `${this.sharedApiUrl}/auth/login?${params.toString()}`;
  }

  async handleCallback(code: string, _state: string): Promise<SSOCallbackResult<StudioUser>> {
    // The shared API already consumed the OAuth code and passes the sealed
    // session directly as the `code` parameter in the redirect to this callback.
    // Validate it to get user info.
    this.logger.debug('SSO callback: validating sealed session via shared API', {
      sharedApiUrl: this.sharedApiUrl,
      codeLength: code?.length,
    });
    const user = await this.verifySessionCookie(code);
    if (!user) {
      this.logger.error('SSO callback: session validation failed — verifySessionCookie returned null', {
        sharedApiUrl: this.sharedApiUrl,
        codeLength: code?.length,
      });
      throw new Error('Session validation failed');
    }

    // Omit `cookies` so the Mastra server fallback path calls
    // createSession() + getSessionHeaders() to build a cookie scoped to
    // the deployed instance's domain.
    return {
      user,
      tokens: {
        accessToken: code,
      },
    };
  }

  setCallbackCookieHeader(_cookieHeader: string | null): void {
    // No-op: we don't use PKCE cookies — the shared API handles the full OAuth flow
  }

  getLoginCookies(): string[] | undefined {
    // No PKCE cookies needed — shared API manages the OAuth state
    return undefined;
  }

  getLoginButtonConfig(): SSOLoginConfig {
    return {
      provider: 'mastra-studio',
      text: 'Sign in with Mastra',
      description:
        'Your deployed Studio is secured by your Mastra account. Sign in with the same email you used to sign up on mastra.ai.',
    };
  }

  async getLogoutUrl(_redirectUri: string, request?: Request): Promise<string | null> {
    const sessionCookie = this.readSessionCookie(request?.headers.get('Cookie'))?.value;

    if (!sessionCookie) return null;

    try {
      const res = await fetch(`${this.sharedApiUrl}/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${COOKIE_NAME}=${sessionCookie}`,
        },
      });

      if (res.ok) {
        const data = (await res.json()) as { ok: boolean; logoutUrl?: string };
        return data.logoutUrl ?? null;
      }
    } catch {
      // Failed to get logout URL — return null
    }

    return null;
  }

  // ---------------------------------------------------------------------------
  // ISessionProvider
  // ---------------------------------------------------------------------------

  async createSession(userId: string, metadata?: Record<string, unknown>): Promise<Session> {
    const now = new Date();
    return {
      id: (metadata?.accessToken as string) || crypto.randomUUID(),
      userId,
      expiresAt: new Date(now.getTime() + this.sessionMaxAgeSeconds * 1000),
      createdAt: now,
      metadata,
    };
  }

  async validateSession(sessionId: string): Promise<Session | null> {
    const user = await this.verifySessionCookie(sessionId);
    if (!user) return null;

    const now = new Date();
    return {
      id: sessionId,
      userId: user.id,
      expiresAt: new Date(now.getTime() + this.sessionMaxAgeSeconds * 1000),
      createdAt: now,
    };
  }

  async destroySession(sessionId: string): Promise<void> {
    try {
      await fetch(`${this.sharedApiUrl}/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: `${COOKIE_NAME}=${sessionId}`,
        },
      });
    } catch {
      // Best effort
    }
  }

  async refreshSession(sessionId: string): Promise<Session | null> {
    try {
      // Call the shared API's /auth/refresh endpoint to get a fresh access token
      const res = await fetch(`${this.sharedApiUrl}/auth/refresh`, {
        method: 'GET',
        headers: {
          Cookie: `${COOKIE_NAME}=${sessionId}`,
        },
      });

      if (!res.ok) {
        this.logger.warn('refreshSession: shared API refresh returned non-OK status', {
          status: res.status,
          url: `${this.sharedApiUrl}/auth/refresh`,
        });
        // Refresh failed, fall back to validation (will likely also fail)
        return this.validateSession(sessionId);
      }

      // Parse the new sealed session from Set-Cookie header
      const setCookie = res.headers.get('Set-Cookie');
      const newSessionId = setCookie ? parseCookieFromHeader(setCookie, COOKIE_NAME) : null;

      if (!newSessionId) {
        this.logger.warn('refreshSession: no Set-Cookie header in refresh response');
        // No new cookie returned, fall back to validation with original
        return this.validateSession(sessionId);
      }

      // Verify the new session works and return it
      const user = await this.verifySessionCookie(newSessionId);
      if (!user) return null;

      const now = new Date();
      return {
        id: newSessionId,
        userId: user.id,
        expiresAt: new Date(now.getTime() + this.sessionMaxAgeSeconds * 1000),
        createdAt: now,
      };
    } catch (error) {
      this.logger.error('refreshSession: fetch to shared API failed', {
        url: `${this.sharedApiUrl}/auth/refresh`,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      });
      // On error, fall back to validation
      return this.validateSession(sessionId);
    }
  }

  getSessionIdFromRequest(request: Request): string | null {
    return this.readSessionCookie(request.headers.get('Cookie'))?.value ?? null;
  }

  /**
   * The browser session cookie on a request: this provider's cookie
   * (`__Host-wos-session` on secure deployments) first, then — only to migrate
   * sessions issued by earlier releases — the unprefixed `wos-session`.
   */
  private readSessionCookie(cookieHeader: string | null | undefined): { value: string; legacy: boolean } | null {
    const current = parseCookie(cookieHeader, this.sessionCookieName);
    if (current) return { value: current, legacy: false };
    if (this.sessionCookieName === LEGACY_SESSION_COOKIE_NAME) return null;
    const legacy = parseCookie(cookieHeader, LEGACY_SESSION_COOKIE_NAME);
    return legacy ? { value: legacy, legacy: true } : null;
  }

  /**
   * A request authenticated with a legacy `wos-session` cookie: re-issue the
   * session under this provider's cookie so the browser stops depending on the
   * legacy (possibly shared-domain) copy. The legacy copy itself is expired on
   * the next sign-in, refresh or sign-out (see `getLegacySessionClearCookies`).
   */
  private queueSessionCookieMigration(request: MastraAuthRequest, sessionId: string): void {
    const rawRequest = getWebRequest(request);
    if (!rawRequest || this.pendingResponseHeaders.has(rawRequest)) return;
    this.pendingResponseHeaders.set(
      rawRequest,
      this.getSessionHeaders({ id: sessionId, userId: '', expiresAt: new Date(), createdAt: new Date() }),
    );
  }

  getSessionHeaders(session: Session): Record<string, string> {
    return {
      'Set-Cookie': this.buildSessionCookie(`${this.sessionCookieName}=${session.id}`, [
        `Max-Age=${this.sessionMaxAgeSeconds}`,
      ]),
    };
  }

  getClearSessionHeaders(): Record<string, string> {
    return { 'Set-Cookie': this.buildSessionCookie(`${this.sessionCookieName}=`, ['Max-Age=0']) };
  }

  /**
   * `Set-Cookie` values expiring legacy copies of the session cookie: the
   * unprefixed `wos-session` on this host and on every domain an earlier
   * release (or the platform) scoped it to. Servers send these with every
   * response that sets or clears the session cookie.
   */
  getLegacySessionClearCookies(): string[] {
    return [...this.legacyClearCookies];
  }

  private buildSessionCookie(nameValue: string, extra: string[]): string {
    const parts = [nameValue, 'HttpOnly', 'SameSite=Lax', 'Path=/', ...extra];
    if (this.useProductionCookies) parts.push('Secure');
    // Never on `__Host-` cookies: browsers reject a `__Host-` cookie with a Domain.
    if (this.cookieDomain && this.sessionCookieName !== HOST_SESSION_COOKIE_NAME) {
      parts.push(`Domain=${this.cookieDomain}`);
    }
    return parts.join('; ');
  }

  // ---------------------------------------------------------------------------
  // IUserProvider
  // ---------------------------------------------------------------------------

  async getCurrentUser(request: Request): Promise<StudioUser | null> {
    const sessionCookie = this.readSessionCookie(request.headers.get('Cookie'));

    if (sessionCookie) {
      const user = await this.verifySessionCookie(sessionCookie.value, request);
      if (user && sessionCookie.legacy) this.queueSessionCookieMigration(request, sessionCookie.value);
      return user;
    }

    // Try bearer token
    const authHeader = request.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      return this.verifyBearerToken(authHeader.slice(7));
    }

    return null;
  }

  async getUser(userId: string): Promise<StudioUser | null> {
    const [user] = await this.getUsers([userId]);
    return user ?? null;
  }

  /**
   * Resolve user IDs against the organization's member list. The cached list
   * is never dropped: it's checked for updates in the background once a day,
   * and fetched right away when it doesn't know a requested ID (at most once a
   * minute). A failed fetch keeps serving the last list.
   */
  async getUsers(userIds: string[]): Promise<Array<StudioUser | null>> {
    let directory = this.memberDirectory;
    const now = Date.now();
    const missing = !directory || userIds.some(id => !directory?.users.has(id));
    const canFetch =
      this.memberDirectoryFetchStartedAt === undefined ||
      now - this.memberDirectoryFetchStartedAt >= MEMBER_DIRECTORY_MIN_REFRESH_INTERVAL_MS;
    if (missing && (canFetch || this.memberDirectoryRefresh)) {
      directory = (await this.refreshMemberDirectory()) ?? directory;
    } else if (directory && now - directory.fetchedAt >= MEMBER_DIRECTORY_MAX_AGE_MS && canFetch) {
      void this.refreshMemberDirectory();
    }
    return userIds.map(id => directory?.users.get(id) ?? null);
  }

  /** Whether the deployment has a platform credential to list the organization's members with. */
  get canListMembers(): boolean {
    return this.platformCredentials.length > 0;
  }

  /**
   * Look up someone in the organization's member list as it was at most
   * `maxAgeMs` ago (default one minute), fetching it again when older. For
   * access decisions: a role change or removal counts within that window.
   * `null` means the fresh list doesn't name them; throws when the list
   * can't be fetched, so an outage isn't mistaken for a non-member. After a
   * failed fetch, lookups throw for ten seconds without asking again.
   */
  async getCurrentMember(
    userId: string,
    { maxAgeMs = MEMBER_DIRECTORY_MIN_REFRESH_INTERVAL_MS }: { maxAgeMs?: number } = {},
  ): Promise<StudioUser | null> {
    let directory = this.memberDirectory;
    if (!directory || Date.now() - directory.fetchedAt >= maxAgeMs) {
      const failedAt = this.memberDirectoryFailedAt;
      if (failedAt !== undefined && Date.now() - failedAt < MEMBER_DIRECTORY_FAILURE_BACKOFF_MS) {
        throw new Error('Could not fetch the organization member list');
      }
      directory = await this.refreshMemberDirectory();
      if (!directory) throw new Error('Could not fetch the organization member list');
    }
    return directory.users.get(userId) ?? null;
  }

  private refreshMemberDirectory(): Promise<MemberDirectory | null> {
    if (this.platformCredentials.length === 0) return Promise.resolve(null);
    if (!this.memberDirectoryRefresh) {
      this.memberDirectoryFetchStartedAt = Date.now();
      this.memberDirectoryRefresh = this.fetchMemberDirectoryWithAnyCredential()
        .then(directory => {
          this.memberDirectoryFailedAt = directory ? undefined : Date.now();
          return directory;
        })
        .finally(() => {
          this.memberDirectoryRefresh = null;
        });
    }
    return this.memberDirectoryRefresh;
  }

  /** Try each credential in order, moving on only when the shared API refuses one (401/403). */
  private async fetchMemberDirectoryWithAnyCredential(): Promise<MemberDirectory | null> {
    for (const token of this.platformCredentials) {
      const result = await this.fetchMemberDirectory(token);
      if (result !== 'refused') return result;
    }
    // Only now: refusals are expected while a later credential (e.g. the org key) can still succeed.
    this.reportMemberDirectoryFailure('shared API refused every platform credential', {
      credentials: this.platformCredentials.length,
    });
    return null;
  }

  private async fetchMemberDirectory(token: string): Promise<MemberDirectory | 'refused' | null> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (this.organizationId) headers['x-organization-id'] = this.organizationId;
    const users = new Map<string, StudioUser>();
    let after: string | undefined;
    try {
      for (let page = 0; page < MEMBER_DIRECTORY_MAX_PAGES; page++) {
        const query = new URLSearchParams({ limit: String(MEMBER_DIRECTORY_PAGE_LIMIT) });
        if (after) query.set('after', after);
        const res = await fetch(`${this.sharedApiUrl}/org/members?${query}`, {
          headers,
          signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
        });
        if (res.status === 401 || res.status === 403) return 'refused';
        if (!res.ok) {
          this.reportMemberDirectoryFailure('shared API refused the member list', { status: res.status });
          return null;
        }
        const data = (await res.json()) as MemberListPage;
        for (const member of data.members) {
          users.set(member.userId, {
            id: member.userId,
            email: member.email,
            name: [member.firstName, member.lastName].filter(Boolean).join(' ') || undefined,
            avatarUrl: member.profilePictureUrl ?? undefined,
            organizationId: this.organizationId,
            role: member.role ?? undefined,
          });
        }
        if (!data.nextCursor) {
          this.memberDirectory = { users, fetchedAt: Date.now() };
          return this.memberDirectory;
        }
        after = data.nextCursor;
      }
    } catch (error) {
      this.reportMemberDirectoryFailure('member list fetch failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    // A list cut off at the page cap would drop members, so keep the previous one.
    this.reportMemberDirectoryFailure('member list exceeded the page limit', {
      pages: MEMBER_DIRECTORY_MAX_PAGES,
    });
    return null;
  }

  /** Warn on the first failure only: every lookup retries, so later ones would repeat it each minute. */
  private reportMemberDirectoryFailure(message: string, details: Record<string, unknown>): void {
    if (this.memberDirectoryFailureReported) {
      this.logger.debug(`getUsers: ${message}`, details);
      return;
    }
    this.logger.warn(`getUsers: ${message}`, details);
    this.memberDirectoryFailureReported = true;
  }

  // ---------------------------------------------------------------------------
  // IOrganizationsProvider
  // ---------------------------------------------------------------------------

  /**
   * Ensure the user belongs to an organization, bootstrapping a personal org
   * on first use when they have none.
   *
   * Because the shared API's org endpoints are cookie-authenticated but this
   * method only receives a userId, we look up the user's sealed session cookie
   * from the {@link userSessionCookies} cache populated by
   * {@link verifySessionCookie}. If we have never seen a cookie for this user
   * (e.g. bearer-token flow, or the cache was evicted), we skip bootstrap and
   * return `undefined` — the caller keeps the user in their current no-org
   * state and the next authenticated request retries.
   *
   * Best-effort: any shared-API failure returns `undefined` rather than
   * throwing, mirroring `MastraAuthWorkos.ensureOrganization`.
   */
  async ensureOrganization(userId: string): Promise<string | undefined> {
    // Dedupe concurrent bootstraps for the same user — otherwise parallel tabs
    // for a brand-new user each POST /auth/orgs and create duplicate personal
    // organizations.
    const inFlight = this.organizationBootstrapInFlight.get(userId);
    if (inFlight) return inFlight;

    const bootstrap = this.doEnsureOrganization(userId).finally(() => {
      this.organizationBootstrapInFlight.delete(userId);
    });
    this.organizationBootstrapInFlight.set(userId, bootstrap);
    return bootstrap;
  }

  private async doEnsureOrganization(userId: string): Promise<string | undefined> {
    const sessionCookie = this.userSessionCookies.get(userId);
    if (!sessionCookie) {
      this.logger.debug('ensureOrganization: no cached session cookie for user; skipping bootstrap', { userId });
      return undefined;
    }

    try {
      // Check /auth/me first — the session may already carry an organizationId
      // (existing user) or memberOrgIds we can pick from (multi-org user with
      // no active selection).
      const me = await this.fetchMe(sessionCookie);
      if (me?.organizationId) return me.organizationId;
      if (me?.memberOrgIds && me.memberOrgIds.length > 0) return me.memberOrgIds[0];

      // No org anywhere → create a personal org. The shared API auto-switches
      // the session cookie to the new org, but the browser holds the sealed
      // cookie, not us, so we can't update it in-place. Next validated request
      // will observe the new org via /auth/me.
      const orgName = me?.user?.email ? `${me.user.email}'s org` : `Personal (${userId})`;
      const res = await fetch(`${this.sharedApiUrl}/auth/orgs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `${COOKIE_NAME}=${sessionCookie}`,
        },
        body: JSON.stringify({ name: orgName }),
      });

      if (!res.ok) {
        this.logger.warn('ensureOrganization: shared API POST /auth/orgs returned non-OK', {
          status: res.status,
          userId,
        });
        return undefined;
      }

      const data = (await res.json()) as { organization?: { id?: string } };
      return data.organization?.id;
    } catch (error) {
      this.logger.error('ensureOrganization: fetch to shared API failed', {
        userId,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      });
      return undefined;
    }
  }

  /**
   * Whether the user holds an admin-equivalent role in the organization.
   *
   * Fast path: if the org matches the user's currently-active session org, we
   * read the role directly from `/auth/me`. Cross-org path: we call
   * `/auth/orgs` (which returns per-membership roles) and look up the target
   * org. Any shared-API failure resolves to `false`.
   */
  async isOrganizationAdmin(organizationId: string, userId: string): Promise<boolean> {
    const sessionCookie = this.userSessionCookies.get(userId);
    if (!sessionCookie) return false;

    try {
      return isAdminRole(await this.fetchOrganizationRole(sessionCookie, organizationId));
    } catch {
      return false;
    }
  }

  private async fetchOrganizationRole(sessionCookie: string, organizationId: string): Promise<string | undefined> {
    const me = await this.fetchMe(sessionCookie);
    if (me?.organizationId === organizationId) return me.role;
    return this.fetchMembershipRole(sessionCookie, organizationId);
  }

  private async fetchMembershipRole(sessionCookie: string, organizationId: string): Promise<string | undefined> {
    const res = await fetch(`${this.sharedApiUrl}/auth/orgs`, {
      headers: { Cookie: `${COOKIE_NAME}=${sessionCookie}` },
      signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as {
      organizations?: Array<{ id: string; role?: string | null }>;
    };
    return data.organizations?.find(o => o.id === organizationId)?.role ?? undefined;
  }

  private async asPinnedOrganizationMember(user: StudioUser, sessionCookie: string): Promise<StudioUser> {
    const pinnedOrganizationId = this.organizationId;
    if (!pinnedOrganizationId) return user;
    const sessionAlreadyOnPinnedOrganization = user.organizationId === pinnedOrganizationId;
    const memberOfPinnedOrganization = user.memberOrgIds?.includes(pinnedOrganizationId) ?? false;
    if (sessionAlreadyOnPinnedOrganization || !memberOfPinnedOrganization) return user;
    const roleInPinnedOrganization = await this.fetchMembershipRole(sessionCookie, pinnedOrganizationId);
    // Role and permissions came with the session's org; RBAC re-derives permissions from the role.
    return { ...user, organizationId: pinnedOrganizationId, role: roleInPinnedOrganization, permissions: undefined };
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Record the sealed session cookie last seen for a user so
   * {@link ensureOrganization} / {@link isOrganizationAdmin} can act on their
   * behalf. LRU-evicted at {@link maxCachedSessions} entries.
   */
  private rememberUserSession(userId: string, sessionCookie: string): void {
    // Refresh recency by re-inserting.
    this.userSessionCookies.delete(userId);
    this.userSessionCookies.set(userId, sessionCookie);
    if (this.userSessionCookies.size > this.maxCachedSessions) {
      const oldest = this.userSessionCookies.keys().next().value;
      if (oldest !== undefined) this.userSessionCookies.delete(oldest);
    }
  }

  /** Cache key for a verified credential — hash, never the raw secret. */
  private async verificationKey(kind: 'cookie' | 'bearer', credential: string): Promise<string> {
    const digest = new Uint8Array(
      await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${kind}:${credential}`)),
    );
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  private getCachedVerification(key: string): StudioUser | null | undefined {
    const entry = this.verifiedCredentials.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.verifiedCredentials.delete(key);
      return undefined;
    }
    return entry.user;
  }

  private cacheVerification(key: string, user: StudioUser | null, expiresAt = Date.now() + VERIFY_CACHE_TTL_MS): void {
    this.verifiedCredentials.delete(key);
    this.verifiedCredentials.set(key, { user, expiresAt });
    if (this.verifiedCredentials.size > this.maxCachedVerifications) {
      const oldest = this.verifiedCredentials.keys().next().value;
      if (oldest !== undefined) this.verifiedCredentials.delete(oldest);
    }
  }

  /**
   * Read every `Set-Cookie` header from a response, falling back to the
   * single-value accessor on runtimes without `Headers.getSetCookie()`.
   */
  private readSetCookieHeaders(res: Response): string[] {
    const headers = res.headers as Headers & { getSetCookie?: () => string[] };
    if (typeof headers.getSetCookie === 'function') {
      return headers.getSetCookie();
    }
    const single = res.headers.get('Set-Cookie');
    return single ? [single] : [];
  }

  private readRotatedCookie(res: Response, oldSessionCookie: string): string | null {
    const rotatedCookieHeader = this.readSetCookieHeaders(res).find(
      h => parseCookieFromHeader(h, COOKIE_NAME) !== null,
    );
    if (!rotatedCookieHeader) return null;

    const rotatedValue = parseCookieFromHeader(rotatedCookieHeader, COOKIE_NAME);
    if (!rotatedValue || rotatedValue === oldSessionCookie) return null;
    return rotatedValue;
  }

  private forwardRotatedCookie(rotatedValue: string, request: MastraAuthRequest | undefined): void {
    if (!request) return;
    const rawRequest = getWebRequest(request);
    if (!rawRequest) {
      // The browser keeps the old cookie, whose refresh token this rotation
      // used up, so the user will be signed out on a later request.
      this.logger.warn('forwardRotatedCookie: renewed session cookie cannot be forwarded (no web Request)');
      return;
    }
    // Re-issue under this deployment's cookie attributes: the shared API
    // scopes its cookie to its own domain, which browsers on other parent
    // domains (e.g. *.mastra.cloud) would reject.
    const reissued = this.getSessionHeaders({
      id: rotatedValue,
      userId: '',
      expiresAt: new Date(),
      createdAt: new Date(),
    });
    this.pendingResponseHeaders.set(rawRequest, reissued);
    // Later platform calls for this request must send the renewed session:
    // the old one's refresh token is used up.
    this.renewedSessionCookies.set(rawRequest, rotatedValue);
  }

  /**
   * Server middleware hook: emit any response headers the provider
   * accumulated for this request (currently a rotated `Set-Cookie`) and
   * clear them from the provider's per-request state.
   */
  consumePendingResponseHeaders(request: MastraAuthRequest): Record<string, string> | undefined {
    const rawRequest = getWebRequest(request);
    if (!rawRequest) return undefined;
    const headers = this.pendingResponseHeaders.get(rawRequest);
    if (!headers) return undefined;
    this.pendingResponseHeaders.delete(rawRequest);
    return headers;
  }

  /**
   * Call the shared API as the request's signed-in user. The shared API acts on the
   * session's active organization, not the pinned one. A renewed session cookie is
   * queued for {@link consumePendingResponseHeaders} and sent by later calls for the
   * same request. Returns `null` when the request has no session.
   */
  async fetchAsRequestUser(request: Request, path: string, init: RequestInit = {}): Promise<Response | null> {
    const sessionCookie = this.renewedSessionCookies.get(request) ?? this.getSessionIdFromRequest(request);
    if (!sessionCookie) return null;
    const headers = new Headers(init.headers);
    headers.set('Cookie', `${COOKIE_NAME}=${sessionCookie}`);
    // The shared API refuses a cookie-authenticated write that names no trusted origin, so pass on the browser's.
    const origin = request.headers.get('origin');
    if (origin && !headers.has('Origin')) headers.set('Origin', origin);
    const res = await fetch(`${this.sharedApiUrl}${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
    });
    const rotatedCookie = this.readRotatedCookie(res, sessionCookie);
    if (rotatedCookie) {
      // The old cookie's refresh token is used up, so a user cached against it would fail the next refresh.
      this.verifiedCredentials.delete(await this.verificationKey('cookie', sessionCookie));
      this.forwardRotatedCookie(rotatedCookie, request);
    }
    return res;
  }

  /**
   * Fetch the shared API's `/auth/me` and return the raw response body, or
   * `null` on any non-OK / network error. Split out so `ensureOrganization`
   * and `isOrganizationAdmin` can reuse it without duplicating the shape.
   */
  private async fetchMe(sessionCookie: string): Promise<{
    user?: { id?: string; email?: string };
    organizationId?: string;
    role?: string;
    memberOrgIds?: string[];
  } | null> {
    try {
      const res = await fetch(`${this.sharedApiUrl}/auth/me`, {
        headers: { Cookie: `${COOKIE_NAME}=${sessionCookie}` },
        signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      return (await res.json()) as {
        user?: { id?: string; email?: string };
        organizationId?: string;
        role?: string;
        memberOrgIds?: string[];
      };
    } catch {
      return null;
    }
  }

  /**
   * Forward a sealed session cookie to the shared API's /auth/me endpoint
   * to validate it and get user info.
   */
  private async verifySessionCookie(sessionCookie: string, request?: MastraAuthRequest): Promise<StudioUser | null> {
    const cacheKey = await this.verificationKey('cookie', sessionCookie);
    const cached = this.getCachedVerification(cacheKey);
    if (cached) {
      // Keep the userId → cookie mapping warm for IOrganizationsProvider.
      this.rememberUserSession(cached.id, sessionCookie);
      return cached;
    }

    let verification = this.sessionVerificationsInFlight.get(cacheKey);
    if (!verification) {
      verification = this.doVerifySessionCookie(cacheKey, sessionCookie).finally(() => {
        this.sessionVerificationsInFlight.delete(cacheKey);
      });
      this.sessionVerificationsInFlight.set(cacheKey, verification);
    }
    const { user, rotatedCookie } = await verification;

    // The shared API's `sessionAuth` middleware may have transparently
    // refreshed the sealed cookie — forward the rotated `Set-Cookie` to
    // the browser so its session actually rotates. Without this the
    // sealed cookie would stay frozen at its original value, and the
    // next refresh would hit `invalid_grant`.
    if (rotatedCookie) this.forwardRotatedCookie(rotatedCookie, request);

    // Remember the sealed cookie for this user so IOrganizationsProvider
    // methods (invoked with only a userId) can act on the user's behalf.
    if (user) this.rememberUserSession(user.id, rotatedCookie ?? sessionCookie);
    return user;
  }

  private async doVerifySessionCookie(cacheKey: string, sessionCookie: string): Promise<SessionVerification> {
    let rotatedCookie: string | null = null;
    try {
      const res = await fetch(`${this.sharedApiUrl}/auth/me`, {
        headers: {
          Cookie: `${COOKIE_NAME}=${sessionCookie}`,
        },
        signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
      });
      rotatedCookie = this.readRotatedCookie(res, sessionCookie);

      if (!res.ok) {
        this.logger.warn('verifySessionCookie: shared API returned non-OK status', {
          status: res.status,
          statusText: res.statusText,
          url: `${this.sharedApiUrl}/auth/me`,
        });
        return { user: null, rotatedCookie };
      }

      const data = (await res.json()) as {
        user: {
          id: string;
          email: string;
          firstName: string;
          lastName: string;
          profilePictureUrl?: string;
        };
        organizationId: string;
        role?: string;
        permissions?: string[];
        memberOrgIds?: string[];
      };

      const sessionUser: StudioUser = {
        id: data.user.id,
        email: data.user.email,
        name: [data.user.firstName, data.user.lastName].filter(Boolean).join(' ') || undefined,
        avatarUrl: data.user.profilePictureUrl,
        organizationId: data.organizationId,
        role: data.role,
        permissions: data.permissions,
        memberOrgIds: data.memberOrgIds,
      };
      const user = await this.asPinnedOrganizationMember(sessionUser, rotatedCookie ?? sessionCookie);
      // Don't pin brand-new users in the no-org state: org bootstrap runs on
      // the next request, which must re-read /auth/me to see the new org.
      // A rotated cookie replaces the old one, so the old one is never cached.
      if (user.organizationId && !rotatedCookie) this.cacheVerification(cacheKey, user);
      return { user, rotatedCookie };
    } catch (error) {
      this.logger.error('verifySessionCookie: fetch to shared API failed', {
        url: `${this.sharedApiUrl}/auth/me`,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      });
      return { user: null, rotatedCookie };
    }
  }

  /**
   * Forward a Bearer token to the shared API's /auth/verify endpoint
   * to validate it and get user info (used for CLI tokens).
   */
  private async verifyBearerToken(token: string): Promise<StudioUser | null> {
    const isApiKey = token.startsWith('sk_');
    const cacheKey = await this.verificationKey('bearer', JSON.stringify([token, this.projectId ?? null]));
    const cached = this.getCachedVerification(cacheKey);
    if (cached !== undefined) return cached;
    const startedAt = Date.now();
    const reject = () => {
      if (isApiKey) this.cacheVerification(cacheKey, null, Date.now() + KEY_FAILURE_CACHE_TTL_MS);
      return null;
    };

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'x-mastra-auth-capabilities': 'scoped-api-keys-v1',
      };
      if (this.organizationId) headers['x-organization-id'] = this.organizationId;
      const res = await fetch(`${this.sharedApiUrl}/auth/verify`, {
        headers,
        signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
      });

      if (!res.ok) {
        this.logger.warn('verifyBearerToken: shared API returned non-OK status', {
          status: res.status,
          url: `${this.sharedApiUrl}/auth/verify`,
        });
        return reject();
      }

      const data = (await res.json()) as {
        user: {
          id: string;
          email: string;
          firstName: string;
          lastName: string;
        };
        organizationId: string;
        role?: string;
        memberOrgIds?: string[];
        apiKey?: unknown;
        permissionsScoped?: boolean;
      };
      // Absent metadata is the legacy protocol; present-but-invalid metadata
      // must never turn an explicitly scoped key into a role-based principal.
      if (data.apiKey !== undefined && !isStudioApiKey(data.apiKey)) return reject();
      if (data.permissionsScoped && data.apiKey === undefined) return reject();
      const apiKey = data.apiKey;
      if (apiKey !== undefined) {
        // A verifier that says the key is permission-scoped must send that scope:
        // role grants never stand in for it.
        if (data.permissionsScoped && apiKey.scope === null) return reject();
        const projects = apiKey.scope?.projects;
        if (Array.isArray(projects) && (!this.projectId || !projects.includes(this.projectId))) return reject();
      }

      const user: StudioUser = {
        id: data.user.id,
        email: data.user.email,
        name: [data.user.firstName, data.user.lastName].filter(Boolean).join(' ') || undefined,
        organizationId: data.organizationId,
        role: data.role,
        memberOrgIds: data.memberOrgIds,
        ...(apiKey === undefined ? {} : { apiKey }),
      };
      // Same no-org guard as verifySessionCookie: cache only after the user's
      // organization bootstrap has completed. Key hits never extend the TTL.
      if (user.organizationId) {
        this.cacheVerification(cacheKey, user, (isApiKey ? startedAt : Date.now()) + VERIFY_CACHE_TTL_MS);
      }
      return user;
    } catch (error) {
      this.logger.error('verifyBearerToken: fetch to shared API failed', {
        url: `${this.sharedApiUrl}/auth/verify`,
        error: error instanceof Error ? { message: error.message, stack: error.stack } : String(error),
      });
      return reject();
    }
  }
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

function parseCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  // Exact name match: `wos-session` must not match inside `__Host-wos-session`.
  for (const pair of cookieHeader.split(';')) {
    const eq = pair.indexOf('=');
    if (eq === -1 || pair.slice(0, eq).trim() !== name) continue;
    const value = pair.slice(eq + 1).trim();
    if (value) return value;
  }
  return null;
}

/**
 * WorkOS AuthKit conventionally uses `admin` / `owner` for admin-equivalent
 * roles; the shared API surfaces the WorkOS role slug directly on
 * `/auth/me` and `/auth/orgs`.
 */
function isAdminRole(role: string | undefined): boolean {
  return role === 'admin' || role === 'owner';
}

/**
 * Parse a cookie value from a Set-Cookie header.
 * Set-Cookie format: "name=value; HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600"
 */
function parseCookieFromHeader(setCookieHeader: string, name: string): string | null {
  // Set-Cookie header starts with "name=value" followed by optional attributes
  const parts = setCookieHeader.split(';');
  if (parts.length === 0) return null;

  const [cookieName, ...valueParts] = parts[0]!.split('=');
  if (cookieName?.trim() !== name) return null;

  // Value could contain = characters, so rejoin
  return valueParts.join('=') || null;
}

// ---------------------------------------------------------------------------
// MastraRBACStudio — role-based permission provider for Studio auth
// ---------------------------------------------------------------------------

export interface MastraRBACStudioOptions {
  /**
   * Mapping from role names to permission arrays.
   *
   * @example
   * ```typescript
   * {
   *   admin: ['*'],
   *   member: ['agents:read', 'workflows:*'],
   *   viewer: ['agents:read', 'workflows:read'],
   *   _default: [],
   * }
   * ```
   */
  roleMapping: RoleMapping;
}

/**
 * RBAC provider for Mastra Studio authentication.
 *
 * Maps user roles (from the shared API's /auth/me endpoint) to Mastra permissions
 * using a configurable role mapping.
 */
export class MastraRBACStudio implements IRBACProvider<StudioUser> {
  private options: MastraRBACStudioOptions;

  get roleMapping(): RoleMapping {
    return this.options.roleMapping;
  }

  constructor(options: MastraRBACStudioOptions) {
    this.options = options;
  }

  async getRoles(user: StudioUser): Promise<string[]> {
    return user.role ? [user.role] : [];
  }

  async hasRole(user: StudioUser, role: string): Promise<boolean> {
    const roles = await this.getRoles(user);
    return roles.includes(role);
  }

  async getPermissions(user: StudioUser): Promise<string[]> {
    const scopedPermissions = user.apiKey?.scope?.permissions;
    if (scopedPermissions !== undefined) return scopedPermissions;
    const roles = await this.getRoles(user);
    if (roles.length === 0) {
      return this.options.roleMapping['_default'] ?? [];
    }
    return resolvePermissionsFromMapping(roles, this.options.roleMapping);
  }

  async hasPermission(user: StudioUser, permission: string): Promise<boolean> {
    const permissions = await this.getPermissions(user);
    return permissions.some(p => matchesPermission(p, permission));
  }

  async hasAllPermissions(user: StudioUser, permissions: string[]): Promise<boolean> {
    const userPermissions = await this.getPermissions(user);
    return permissions.every(required => userPermissions.some(p => matchesPermission(p, required)));
  }

  async hasAnyPermission(user: StudioUser, permissions: string[]): Promise<boolean> {
    const userPermissions = await this.getPermissions(user);
    return permissions.some(required => userPermissions.some(p => matchesPermission(p, required)));
  }
}
