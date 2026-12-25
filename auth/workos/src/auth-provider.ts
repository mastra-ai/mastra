/**
 * MastraAuthWorkos - WorkOS authentication provider for Mastra.
 *
 * Uses @workos/authkit-session for session management with encrypted
 * cookie-based sessions that persist across server restarts.
 */

import type {
  AuthInitContext,
  IAuthInit,
  IOrganizationsProvider,
  IUserProvider,
  ISSOProvider,
  ISessionProvider,
  Session,
  SSOCallbackResult,
  SSOLoginConfig,
} from '@internal/auth';
import type { EEUser } from '@internal/auth/ee';
import type { MastraAuthProviderOptions } from '@internal/auth/provider';
import { MastraAuthProvider } from '@internal/auth/provider';
import { verifyJwks } from '@mastra/auth';
import type { JwtPayload } from '@mastra/auth';
import { AuthService, sessionEncryption } from '@workos/authkit-session';
import type { AuthKitConfig } from '@workos/authkit-session';
import { WorkOS } from '@workos-inc/node';
import type { OrganizationMembership } from '@workos-inc/node';
import { LRUCache } from 'lru-cache';

type HonoRequestLike = {
  raw?: Request;
  headers?: Headers;
  header(name: string): string | undefined;
};

type MastraAuthRequest = Request | HonoRequestLike;

function getWebRequest(request: MastraAuthRequest): Request | undefined {
  if (request instanceof Request) {
    return request;
  }

  return request.raw instanceof Request ? request.raw : undefined;
}

import { WebSessionStorage } from './session-storage.js';
import type { WorkOSUser, MastraAuthWorkosOptions } from './types.js';
import { mapWorkOSUserToEEUser } from './types.js';

/**
 * Default cookie password for development (MUST be overridden in production).
 * Generated once per process to ensure consistency during dev.
 */
const DEV_COOKIE_PASSWORD = crypto.randomUUID() + crypto.randomUUID(); // 72 chars
const MEMBERSHIP_CACHE_TTL_MS = 60 * 1000;
const MEMBERSHIP_CACHE_MAX_SIZE = 1000;

/** Pull a stable error code out of a WorkOS SDK error, if present. */
function workosErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as { code?: unknown; rawData?: { code?: unknown } };
  if (typeof e.code === 'string') return e.code;
  if (e.rawData && typeof e.rawData.code === 'string') return e.rawData.code;
  return undefined;
}

/**
 * True when `createOrganization` rejected because an org is already bound to
 * this `externalId` — i.e. a prior bootstrap created the org but never attached
 * the membership. The org can be recovered via `getOrganizationByExternalId`.
 */
function isExternalIdAlreadyUsed(error: unknown): boolean {
  return workosErrorCode(error) === 'external_id_already_used';
}

/**
 * True when `createOrganizationMembership` rejected because the user is already
 * a member of the org. Safe to ignore: the desired end state already holds.
 */
function isMembershipAlreadyExists(error: unknown): boolean {
  const code = workosErrorCode(error);
  return code === 'organization_membership_already_exists' || code === 'entity_already_exists';
}

/**
 * Mastra authentication provider for WorkOS.
 *
 * Uses WorkOS AuthKit with encrypted cookie-based sessions.
 * Sessions are stored in cookies, so they persist across server restarts.
 *
 * @example Basic usage with SSO
 * ```typescript
 * import { MastraAuthWorkos } from '@mastra/auth-workos';
 *
 * const auth = new MastraAuthWorkos({
 *   apiKey: process.env.WORKOS_API_KEY,
 *   clientId: process.env.WORKOS_CLIENT_ID,
 *   redirectUri: 'https://myapp.com/auth/callback',
 *   cookiePassword: process.env.WORKOS_COOKIE_PASSWORD, // min 32 chars
 * });
 * ```
 */
export class MastraAuthWorkos
  extends MastraAuthProvider<WorkOSUser>
  implements IUserProvider<EEUser>, ISSOProvider<EEUser>, ISessionProvider<Session>, IOrganizationsProvider, IAuthInit
{
  protected workos: WorkOS;
  protected clientId: string;
  protected redirectUri: string;
  protected ssoConfig: MastraAuthWorkosOptions['sso'];
  protected authService: AuthService<Request, Response>;
  protected config: AuthKitConfig;
  /** The organization this deployment is pinned to: only its active members can sign in. */
  readonly pinnedOrganizationId?: string;
  protected fetchMemberships: boolean;
  protected trustJwtClaims: boolean;
  protected jwtClaimOptions?: MastraAuthWorkosOptions['jwtClaims'];
  protected mapJwtPayloadToUser?: MastraAuthWorkosOptions['mapJwtPayloadToUser'];
  protected membershipCache: LRUCache<string, OrganizationMembership[]>;
  private outsidePinnedOrganization = new WeakSet<Request>();

  constructor(options?: MastraAuthWorkosOptions) {
    super({ name: options?.name ?? 'workos' });

    const apiKey = options?.apiKey ?? process.env.WORKOS_API_KEY;
    const clientId = options?.clientId ?? process.env.WORKOS_CLIENT_ID;
    // The redirect URI may be resolved later: `init()` derives it from the
    // host's `publicUrl` when neither the option nor the env var is set.
    // `getLoginUrl()` fails with a clear error if it never resolves.
    const redirectUri = options?.redirectUri ?? process.env.WORKOS_REDIRECT_URI ?? '';
    const cookiePassword =
      options?.session?.cookiePassword ?? process.env.WORKOS_COOKIE_PASSWORD ?? DEV_COOKIE_PASSWORD;

    if (!apiKey || !clientId) {
      throw new Error(
        'WorkOS API key and client ID are required. ' +
          'Provide them in the options or set WORKOS_API_KEY and WORKOS_CLIENT_ID environment variables.',
      );
    }

    if (cookiePassword.length < 32) {
      throw new Error(
        'Cookie password must be at least 32 characters. ' +
          'Set WORKOS_COOKIE_PASSWORD environment variable or provide session.cookiePassword option.',
      );
    }

    this.clientId = clientId;
    this.redirectUri = redirectUri;
    this.ssoConfig = options?.sso;
    this.pinnedOrganizationId = options?.organizationId || process.env.WORKOS_ORGANIZATION_ID || undefined;
    this.fetchMemberships = options?.fetchMemberships ?? false;
    this.trustJwtClaims = options?.trustJwtClaims ?? false;
    this.jwtClaimOptions = options?.jwtClaims;
    this.mapJwtPayloadToUser = options?.mapJwtPayloadToUser;
    this.membershipCache = new LRUCache<string, OrganizationMembership[]>({
      max: MEMBERSHIP_CACHE_MAX_SIZE,
      ttl: MEMBERSHIP_CACHE_TTL_MS,
    });

    // Create WorkOS client
    this.workos = new WorkOS(apiKey, { ...options?.clientOptions, clientId });

    // Create AuthKit config
    this.config = {
      clientId,
      apiKey,
      redirectUri,
      cookiePassword,
      cookieName: options?.session?.cookieName ?? 'wos_session',
      cookieMaxAge: options?.session?.maxAge ?? 60 * 60 * 24 * 400, // 400 days
      cookieSameSite: options?.session?.sameSite?.toLowerCase() as 'lax' | 'strict' | 'none' | undefined,
      cookieDomain: undefined,
      apiHttps: true,
    };

    // Create session storage and auth service
    const storage = new WebSessionStorage(this.config);
    // Cast needed: @workos/authkit-session pins @workos-inc/node@8.0.0 but we use 8.8.0.
    // The runtime API is compatible; only private HttpClient types differ.
    this.authService = new AuthService(this.config, storage, this.workos as any, sessionEncryption);

    this.registerOptions(options as MastraAuthProviderOptions<WorkOSUser>);

    if (cookiePassword === DEV_COOKIE_PASSWORD) {
      console.warn(
        '[WorkOS] Using auto-generated cookie password for development. ' +
          'Sessions will not persist across server restarts. ' +
          'Set WORKOS_COOKIE_PASSWORD for persistent sessions.',
      );
    }
  }

  // ============================================================================
  // MastraAuthProvider Implementation
  // ============================================================================

  /**
   * Authenticate a bearer token or session cookie.
   *
   * Uses AuthKit's withAuth() for cookie-based sessions, falls back to
   * JWT verification for bearer tokens.
   */
  async authenticateToken(token: string, request: MastraAuthRequest): Promise<WorkOSUser | null> {
    try {
      // First try session-based auth via AuthKit
      const webRequest = getWebRequest(request);
      const { auth } = webRequest ? await this.authService.withAuth(webRequest) : { auth: { user: null } };

      if (auth.user) {
        // Fetch memberships only when FGA is configured (fetchMemberships: true).
        // Skipping this call avoids an extra network round-trip on every
        // authenticated request when FGA is not in use.
        let memberships: OrganizationMembership[] | undefined;
        let organizationId = auth.organizationId;
        if (this.fetchMemberships) {
          try {
            memberships = await this.getMemberships(auth.user.id);
            organizationId ??= this.getSingleMembershipOrganizationId(memberships);
          } catch {
            // Ignore membership fetch errors — FGA will gracefully degrade
          }
        }

        const user = await this.pinToOrganization({
          ...mapWorkOSUserToEEUser(auth.user),
          workosId: auth.user.id,
          organizationId,
          memberships,
        });
        if (!user && webRequest) this.outsidePinnedOrganization.add(webRequest);
        return user;
      }

      // Fall back to JWT verification for bearer tokens
      if (token) {
        const jwksUri = this.workos.userManagement.getJwksUrl(this.clientId);
        const payload = await verifyJwks(token, jwksUri);
        const jwtUser = this.resolveJwtPayloadUser(payload);

        if (this.trustJwtClaims && jwtUser?.id && jwtUser?.workosId) {
          return await this.resolveTrustedJwtUser(jwtUser);
        }

        if (payload?.sub) {
          try {
            const user = await this.workos.userManagement.getUser(payload.sub);
            let memberships: OrganizationMembership[] | undefined;

            // Fetch memberships only when FGA is configured (fetchMemberships: true).
            if (this.fetchMemberships) {
              try {
                memberships = await this.getMemberships(user.id);
              } catch {
                memberships = undefined;
              }
            }

            return await this.pinToOrganization(
              this.mergeJwtPayloadUser(
                {
                  ...mapWorkOSUserToEEUser(user),
                  workosId: user.id,
                  organizationId: this.getSingleMembershipOrganizationId(memberships),
                  memberships,
                },
                jwtUser,
                { trustOrganizationClaims: this.trustJwtClaims },
              ),
              jwtUser?.organizationId,
            );
          } catch {
            if (this.trustJwtClaims && jwtUser?.id && jwtUser?.workosId) {
              return await this.resolveTrustedJwtUser(jwtUser);
            }
            return null;
          }
        }

        if (this.trustJwtClaims && jwtUser?.id && jwtUser?.workosId) {
          return await this.resolveTrustedJwtUser(jwtUser);
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Whether `authenticateToken()` turned this request down because its session
   * belongs to someone who isn't an active member of the pinned organization.
   */
  isOutsidePinnedOrganization(request: Request): boolean {
    return this.outsidePinnedOrganization.has(request);
  }

  /**
   * Authorize a user for access.
   */
  async authorizeUser(user: WorkOSUser): Promise<boolean> {
    if (!user?.id || !user.workosId) return false;
    return !this.pinnedOrganizationId || user.organizationId === this.pinnedOrganizationId;
  }

  // ============================================================================
  // IUserProvider Implementation
  // ============================================================================

  /**
   * Get the current user from the request using AuthKit session.
   */
  async getCurrentUser(request: Request): Promise<EEUser | null> {
    try {
      const { auth, refreshedSessionData } = await this.authService.withAuth(request);

      if (!auth.user) {
        return null;
      }

      // Get organizationId from JWT claims, or fall back to fetching from memberships.
      // The fallback fetch is skipped when fetchMemberships is false (FGA not configured)
      // to avoid an extra network call on every authenticated request.
      let organizationId = auth.organizationId;
      let memberships: OrganizationMembership[] | undefined;
      if (this.fetchMemberships) {
        try {
          memberships = await this.getMemberships(auth.user.id);
          organizationId ??= this.getSingleMembershipOrganizationId(memberships);
        } catch {
          // Ignore membership fetch errors
        }
      }

      // Build user with session data
      const user: WorkOSUser = {
        ...mapWorkOSUserToEEUser(auth.user),
        workosId: auth.user.id,
        organizationId,
        memberships,
      };

      // If session was refreshed, attach to user object for caller to save
      if (refreshedSessionData) {
        (user as any)._refreshedSessionData = refreshedSessionData;
      }

      return await this.pinToOrganization(user);
    } catch {
      return null;
    }
  }

  /**
   * Get a user by their ID.
   */
  async getUser(userId: string): Promise<WorkOSUser | null> {
    try {
      // Always with the memberships: without a session, only they tell which organizations the user belongs to.
      const [user, memberships] = await Promise.all([
        this.workos.userManagement.getUser(userId),
        this.getMemberships(userId).catch(() => undefined),
      ]);
      return {
        ...mapWorkOSUserToEEUser(user),
        workosId: user.id,
        organizationId: this.getSingleMembershipOrganizationId(memberships),
        memberships,
      };
    } catch {
      return null;
    }
  }

  /**
   * Get the URL to the user's profile page.
   */
  getUserProfileUrl(user: EEUser): string {
    return `/profile/${user.id}`;
  }

  private async getMemberships(userId: string): Promise<OrganizationMembership[]> {
    const cached = this.membershipCache.get(userId);
    if (cached) {
      return cached;
    }

    try {
      const response = await this.workos.userManagement.listOrganizationMemberships({
        userId,
      });

      const memberships = await response.autoPagination();
      this.membershipCache.set(userId, memberships);
      return memberships;
    } catch (error) {
      this.membershipCache.delete(userId);
      throw error;
    }
  }

  /**
   * Scope a user to the pinned organization, or return `null` when they are not
   * an active member of it. Throws when memberships cannot be read, which callers
   * treat as unauthenticated.
   *
   * A token's role and permissions count only in the organization it was issued
   * for, so they are dropped when that isn't the pinned one: the membership decides.
   */
  private async pinToOrganization(user: WorkOSUser, tokenOrganizationId?: string): Promise<WorkOSUser | null> {
    if (!this.pinnedOrganizationId) return user;

    const memberships = await this.getMemberships(user.workosId);
    const membership = memberships.find(m => m.organizationId === this.pinnedOrganizationId && m.status === 'active');
    if (!membership) return null;

    const pinned: WorkOSUser & { role?: unknown; roles?: unknown; permissions?: unknown } = { ...user };
    if (tokenOrganizationId !== this.pinnedOrganizationId) {
      delete pinned.role;
      delete pinned.roles;
      delete pinned.permissions;
    }

    return {
      ...pinned,
      organizationId: this.pinnedOrganizationId,
      organizationMembershipId: membership.id,
      memberships: [membership],
    };
  }

  /**
   * People (`user_` IDs) must be active members of the pinned organization, whatever
   * their token claims. Service accounts have no memberships to look up, so their
   * trusted organization claim decides. They list no memberships, rather than leaving
   * them out, so callers don't look up other organizations.
   */
  private async resolveTrustedJwtUser(jwtUser: WorkOSUser): Promise<WorkOSUser | null> {
    if (this.pinnedOrganizationId) {
      if (jwtUser.organizationId && jwtUser.organizationId !== this.pinnedOrganizationId) return null;
      if (!jwtUser.organizationId || jwtUser.workosId.startsWith('user_')) {
        return this.pinToOrganization(jwtUser, jwtUser.organizationId);
      }
      return { ...jwtUser, memberships: [] };
    }
    return this.attachMembershipsIfNeeded(jwtUser);
  }

  private async attachMembershipsIfNeeded(user: WorkOSUser): Promise<WorkOSUser> {
    if (!this.fetchMemberships || user.organizationMembershipId) {
      return user;
    }

    try {
      const memberships = await this.getMemberships(user.workosId);
      return {
        ...user,
        organizationId: user.organizationId ?? this.getSingleMembershipOrganizationId(memberships),
        memberships,
      };
    } catch {
      return user;
    }
  }

  private getSingleMembershipOrganizationId(memberships?: OrganizationMembership[]): string | undefined {
    return memberships?.length === 1 ? memberships[0]?.organizationId : undefined;
  }

  private resolveJwtPayloadUser(payload: JwtPayload | null): WorkOSUser | null {
    if (!payload) {
      return null;
    }

    const mappedClaims = this.buildUserFromJwtClaims(payload);
    const customMappedClaims = this.mapJwtPayloadToUser?.(payload) ?? undefined;
    const combined = {
      ...(payload as Record<string, unknown>),
      ...(mappedClaims ?? {}),
      ...(customMappedClaims ?? {}),
    } as Partial<WorkOSUser> & Record<string, unknown>;

    const id = typeof combined.id === 'string' ? combined.id : undefined;
    const workosId = typeof combined.workosId === 'string' ? combined.workosId : id;
    if (!id || !workosId) {
      return null;
    }

    const metadata =
      combined.metadata && typeof combined.metadata === 'object' && !Array.isArray(combined.metadata)
        ? combined.metadata
        : undefined;

    return {
      ...combined,
      id,
      workosId,
      email: typeof combined.email === 'string' ? combined.email : undefined,
      name:
        typeof combined.name === 'string' ? combined.name : typeof combined.email === 'string' ? combined.email : id,
      organizationId: typeof combined.organizationId === 'string' ? combined.organizationId : undefined,
      organizationMembershipId:
        typeof combined.organizationMembershipId === 'string' ? combined.organizationMembershipId : undefined,
      metadata: {
        ...(metadata ?? {}),
        workosId,
        ...(typeof combined.organizationId === 'string' ? { organizationId: combined.organizationId } : {}),
        ...(typeof combined.organizationMembershipId === 'string'
          ? { organizationMembershipId: combined.organizationMembershipId }
          : {}),
      },
    };
  }

  private buildUserFromJwtClaims(payload: JwtPayload): Partial<WorkOSUser> | null {
    const userId = this.readJwtClaim(payload, this.jwtClaimOptions?.userId) ?? this.readJwtClaim(payload, 'sub');
    const workosId = this.readJwtClaim(payload, this.jwtClaimOptions?.workosId) ?? userId;

    if (!userId || !workosId) {
      return null;
    }

    return {
      id: userId,
      workosId,
      email: this.readJwtClaim(payload, this.jwtClaimOptions?.email) ?? this.readJwtClaim(payload, 'email'),
      name: this.readJwtClaim(payload, this.jwtClaimOptions?.name) ?? this.readJwtClaim(payload, 'name'),
      organizationId:
        this.readJwtClaim(payload, this.jwtClaimOptions?.organizationId) ?? this.readJwtClaim(payload, 'org_id'),
      organizationMembershipId: this.readJwtClaim(payload, this.jwtClaimOptions?.organizationMembershipId),
    };
  }

  private mergeJwtPayloadUser(
    user: WorkOSUser,
    jwtUser: WorkOSUser | null,
    options?: { trustOrganizationClaims?: boolean },
  ): WorkOSUser {
    if (!jwtUser) {
      return user;
    }

    const trustOrganizationClaims = options?.trustOrganizationClaims ?? true;
    const jwtMetadata = { ...(jwtUser.metadata ?? {}) };
    if (!trustOrganizationClaims) {
      delete jwtMetadata.organizationId;
      delete jwtMetadata.organizationMembershipId;
    }

    return {
      ...jwtUser,
      ...user,
      organizationId: trustOrganizationClaims ? (jwtUser.organizationId ?? user.organizationId) : user.organizationId,
      organizationMembershipId: trustOrganizationClaims
        ? (jwtUser.organizationMembershipId ?? user.organizationMembershipId)
        : user.organizationMembershipId,
      memberships: trustOrganizationClaims ? (user.memberships ?? jwtUser.memberships) : user.memberships,
      metadata: {
        ...jwtMetadata,
        ...(user.metadata ?? {}),
      },
    };
  }

  private readJwtClaim(payload: JwtPayload, claimPath?: string): string | undefined {
    if (!claimPath) {
      return undefined;
    }

    let current: unknown = payload;
    for (const segment of claimPath.split('.')) {
      if (!current || typeof current !== 'object' || !(segment in current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    }

    return typeof current === 'string' ? current : undefined;
  }

  // ============================================================================
  // ISSOProvider Implementation
  // ============================================================================

  /**
   * Get the URL to redirect users to for SSO login.
   */
  getLoginUrl(redirectUri: string, state: string): string {
    const resolvedRedirectUri = redirectUri || this.redirectUri;
    if (!resolvedRedirectUri) {
      throw new Error(
        'WorkOS redirect URI is required. ' +
          'Provide it in the options, set the WORKOS_REDIRECT_URI environment variable, or call init() with a publicUrl.',
      );
    }

    const baseOptions = {
      clientId: this.clientId,
      redirectUri: resolvedRedirectUri,
      state,
    };

    if (this.ssoConfig?.connection) {
      return this.workos.userManagement.getAuthorizationUrl({
        ...baseOptions,
        connectionId: this.ssoConfig.connection,
      });
    } else if (this.ssoConfig?.provider) {
      return this.workos.userManagement.getAuthorizationUrl({
        ...baseOptions,
        provider: this.ssoConfig.provider,
      });
    } else if (this.ssoConfig?.defaultOrganization) {
      return this.workos.userManagement.getAuthorizationUrl({
        ...baseOptions,
        organizationId: this.ssoConfig.defaultOrganization,
      });
    }

    return this.workos.userManagement.getAuthorizationUrl({
      ...baseOptions,
      provider: 'authkit',
    });
  }

  /**
   * Handle the OAuth callback from WorkOS.
   *
   * Uses WorkOS SDK's authenticateWithCode directly instead of AuthKit's handleCallback.
   * AuthKit's handleCallback requires PKCE cookies that must be set during getLoginUrl()
   * and read during handleCallback(), but our ISSOProvider interface separates these
   * calls across different requests without cookie propagation.
   *
   * This approach was the original implementation before commit 6e4d4f5cf3 introduced
   * a regression by switching to AuthKit's handleCallback with dummy Request/Response
   * objects that couldn't provide the required PKCE cookies.
   */
  async handleCallback(code: string, _state: string): Promise<SSOCallbackResult<EEUser>> {
    // Use WorkOS SDK directly to exchange code for tokens (server-side, no PKCE required)
    const authResponse = await this.workos.userManagement.authenticateWithCode({
      clientId: this.clientId,
      code,
    });

    const user: WorkOSUser = {
      ...mapWorkOSUserToEEUser(authResponse.user),
      workosId: authResponse.user.id,
      organizationId: authResponse.organizationId,
    };

    // Create encrypted session cookie using AuthKit's encryption.
    // AuthKit 0.9.x seals Date values itself (it passes `encode: JSON.stringify`),
    // so the timestamps no longer have to be normalized for sealing. We still
    // normalize them to ISO strings: the login-side fix shipped in 1.7.1 (#31652)
    // and the sealed payload is a public boundary other code reads back, so its
    // shape stays stable across the AuthKit upgrade.
    const sessionData = {
      accessToken: authResponse.accessToken,
      refreshToken: authResponse.refreshToken,
      user: {
        ...authResponse.user,
        createdAt: authResponse.user.createdAt.toISOString(),
        updatedAt: authResponse.user.updatedAt.toISOString(),
        lastSignInAt: authResponse.user.lastSignInAt?.toISOString() ?? null,
      },
      organizationId: authResponse.organizationId,
      impersonator: authResponse.impersonator,
    };

    // Use this.config for cookie settings to ensure consistency with read/clear paths
    const cookiePassword = this.config.cookiePassword;
    const cookieName = this.config.cookieName ?? 'wos_session';
    let cookies: string[] | undefined;

    if (cookiePassword) {
      const encryptedSession = await sessionEncryption.sealData(sessionData, { password: cookiePassword });
      // Set cookie with secure defaults matching AuthKit config
      const cookieOptions = [
        `${cookieName}=${encryptedSession}`,
        'Path=/',
        'HttpOnly',
        `SameSite=${this.config.cookieSameSite ?? 'Lax'}`,
        process.env['NODE_ENV'] === 'production' ? 'Secure' : '',
      ]
        .filter(Boolean)
        .join('; ');
      cookies = [cookieOptions];
    }

    return {
      user,
      tokens: {
        accessToken: authResponse.accessToken,
        refreshToken: authResponse.refreshToken,
      },
      cookies,
    };
  }

  /**
   * Get the URL to redirect users to for logout.
   * Extracts session ID from the request's JWT to build a valid WorkOS logout URL.
   *
   * @param redirectUri - URL to redirect to after logout
   * @param request - Request containing session cookie (needed to extract sid)
   * @returns Logout URL or null if no active session
   */
  async getLogoutUrl(redirectUri: string, request?: Request): Promise<string | null> {
    // WorkOS logout requires session_id from the JWT's sid claim
    if (!request) {
      return null;
    }

    try {
      const { auth } = await this.authService.withAuth(request);

      // No active session
      if (!auth.user) {
        return null;
      }

      // Decode JWT to extract sid claim (don't verify, just decode)
      const [, payloadBase64] = auth.accessToken.split('.');
      if (!payloadBase64) {
        return null;
      }

      const payload = JSON.parse(atob(payloadBase64));
      const sessionId = payload.sid;

      if (!sessionId) {
        return null;
      }

      return this.workos.userManagement.getLogoutUrl({ sessionId, returnTo: redirectUri });
    } catch {
      return null;
    }
  }

  /**
   * Get the configuration for rendering the login button.
   */
  getLoginButtonConfig(): SSOLoginConfig {
    let text = 'Sign in';
    if (this.ssoConfig?.provider) {
      const providerNames: Record<string, string> = {
        GoogleOAuth: 'Google',
        MicrosoftOAuth: 'Microsoft',
        GitHubOAuth: 'GitHub',
        AppleOAuth: 'Apple',
      };
      const providerName = providerNames[this.ssoConfig.provider];
      if (providerName) {
        text = `Sign in with ${providerName}`;
      }
    }

    return {
      provider: 'workos',
      text,
    };
  }

  // ============================================================================
  // ISessionProvider Implementation
  // ============================================================================

  /**
   * Create a new session for a user.
   *
   * Note: With AuthKit, sessions are created via handleCallback.
   * This method is kept for interface compatibility.
   */
  async createSession(userId: string, metadata?: Record<string, unknown>): Promise<Session> {
    const sessionId = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.config.cookieMaxAge * 1000);

    return {
      id: sessionId,
      userId,
      createdAt: now,
      expiresAt,
      metadata,
    };
  }

  /**
   * Validate a session.
   *
   * With AuthKit, sessions are validated via withAuth().
   */
  async validateSession(_sessionId: string): Promise<Session | null> {
    // AuthKit handles validation internally via withAuth()
    // This method is kept for interface compatibility
    return null;
  }

  /**
   * Destroy a session.
   */
  async destroySession(_sessionId: string): Promise<void> {
    // AuthKit handles session clearing via signOut()
    // The actual cookie clearing happens in the response headers
  }

  /**
   * Refresh a session.
   */
  async refreshSession(_sessionId: string): Promise<Session | null> {
    // AuthKit handles refresh automatically in withAuth()
    return null;
  }

  /**
   * Extract session ID from a request.
   */
  getSessionIdFromRequest(_request: Request): string | null {
    // With AuthKit, we don't expose the session ID directly
    // The session is managed via encrypted cookies
    return null;
  }

  /**
   * Get response headers to set the session cookie.
   */
  getSessionHeaders(session: Session): Record<string, string> {
    // AuthKit handles cookie setting via saveSession()
    // Check for _sessionCookie from handleCallback
    const sessionCookie = (session as any)._sessionCookie;
    if (sessionCookie) {
      return { 'Set-Cookie': Array.isArray(sessionCookie) ? sessionCookie[0] : sessionCookie };
    }
    return {};
  }

  /**
   * Get response headers to clear the session cookie.
   */
  getClearSessionHeaders(): Record<string, string> {
    const cookieParts = [`${this.config.cookieName}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
    return { 'Set-Cookie': cookieParts.join('; ') };
  }

  // ============================================================================
  // IAuthInit Implementation
  // ============================================================================

  /**
   * One-time host initialization. Resolves the redirect URI from the host's
   * `publicUrl` (`<publicUrl>/auth/callback`) when it was not provided in the
   * options or via `WORKOS_REDIRECT_URI`.
   *
   * Fails at prepare time rather than handing WorkOS an empty redirect URI on
   * the first login (which breaks hosted login with an opaque provider error).
   */
  async init(ctx: AuthInitContext): Promise<void> {
    if (!this.redirectUri && ctx.publicUrl) {
      this.redirectUri = `${ctx.publicUrl}/auth/callback`;
      this.config.redirectUri = this.redirectUri;
      // Rebuild the session storage/auth service so they observe the resolved
      // redirect URI rather than the empty placeholder from construction.
      const storage = new WebSessionStorage(this.config);
      this.authService = new AuthService(this.config, storage, this.workos as any, sessionEncryption);
    }
    if (!this.redirectUri) {
      throw new Error(
        'MastraAuthWorkos could not resolve a callback URL: pass `redirectUri` (WORKOS_REDIRECT_URI) or configure the host `publicUrl`.',
      );
    }
  }

  // ============================================================================
  // IOrganizationsProvider Implementation
  // ============================================================================

  /**
   * Ensure the user belongs to a WorkOS organization, creating a personal org
   * on first use when they have none.
   *
   * - ≥1 membership → return the first org id (they already belong somewhere;
   *   we never auto-create when a membership exists).
   * - 0 memberships → create a personal org + membership and return its id.
   *
   * With a pinned `organizationId`, returns it for active members and
   * `undefined` for everyone else. No personal org is created.
   *
   * Idempotency: the create call carries `externalId = userId` and a stable
   * `idempotencyKey`, so concurrent/retried first logins never create duplicate
   * personal orgs. If a prior run created the org but never attached the
   * membership, the create rejects with `external_id_already_used`; we recover
   * the existing org by `externalId` and (re)attach the membership instead of
   * failing.
   *
   * Best-effort: any WorkOS error (e.g. API key lacking org-create permission)
   * is swallowed and returns `undefined`, leaving the user in their no-org
   * state rather than failing the request.
   */
  async ensureOrganization(userId: string): Promise<string | undefined> {
    try {
      const memberships = await this.workos.userManagement
        .listOrganizationMemberships({ userId })
        .then(page => page.autoPagination());

      if (this.pinnedOrganizationId) {
        return memberships.some(m => m.organizationId === this.pinnedOrganizationId && m.status === 'active')
          ? this.pinnedOrganizationId
          : undefined;
      }

      const firstExisting = memberships.find(m => m.organizationId)?.organizationId;
      if (firstExisting) return firstExisting;

      // Build a predictable personal-org name from the user's profile.
      const profile = await this.workos.userManagement.getUser(userId).catch(() => null);
      const label = profile?.email ?? userId;

      // Create the personal org. A prior partial bootstrap (org created, but
      // the membership step never landed) leaves an org already bound to this
      // externalId, so the create 400s with `external_id_already_used`.
      // Recover by looking the existing org up by externalId instead of
      // dead-ending forever.
      let organizationId: string;
      try {
        const organization = await this.workos.organizations.createOrganization(
          {
            name: `${label}'s org`,
            externalId: userId,
            metadata: { mastraPersonalOrg: 'true', workosUserId: userId },
          },
          { idempotencyKey: `mastra-personal-org:${userId}` },
        );
        organizationId = organization.id;
      } catch (error) {
        if (!isExternalIdAlreadyUsed(error)) throw error;
        const existing = await this.workos.organizations.getOrganizationByExternalId(userId);
        organizationId = existing.id;
      }

      // Idempotently attach the user. If they are already a member (e.g. the
      // org existed from a prior run), tolerate the conflict and keep the org id.
      try {
        await this.workos.userManagement.createOrganizationMembership({ organizationId, userId });
      } catch (error) {
        if (!isMembershipAlreadyExists(error)) throw error;
      }

      // Drop any cached (empty) membership list so the next authenticated
      // request observes the new membership immediately.
      this.membershipCache.delete(userId);

      return organizationId;
    } catch (error) {
      console.warn(
        `[WorkOS] Failed to bootstrap personal organization for user ${userId}. ` +
          'The user will see organization_required until this succeeds. ' +
          'Ensure the WorkOS API key can create organizations/memberships.',
        error,
      );
      return undefined;
    }
  }

  /**
   * Whether the user holds an admin-equivalent role (`admin` or `owner`) in
   * the organization. Provider errors resolve to `false`.
   */
  async isOrganizationAdmin(organizationId: string, userId: string): Promise<boolean> {
    try {
      const memberships = await this.workos.userManagement
        .listOrganizationMemberships({ userId })
        .then(page => page.autoPagination());
      const membership = memberships.find(item => item.organizationId === organizationId);
      if (!membership) return false;
      // Multi-role environments report assigned roles in `roles`; single-role
      // environments only populate the legacy `role` field.
      const slugs = membership.roles?.length ? membership.roles.map(role => role.slug) : [membership.role.slug];
      return slugs.some(slug => slug === 'admin' || slug === 'owner');
    } catch {
      return false;
    }
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  /**
   * Get the underlying WorkOS client.
   */
  getWorkOS(): WorkOS {
    return this.workos;
  }

  /**
   * Get the AuthKit AuthService.
   */
  getAuthService(): AuthService<Request, Response> {
    return this.authService;
  }

  /**
   * Get the configured client ID.
   */
  getClientId(): string {
    return this.clientId;
  }

  /**
   * Get the configured redirect URI.
   */
  getRedirectUri(): string {
    return this.redirectUri;
  }
}
