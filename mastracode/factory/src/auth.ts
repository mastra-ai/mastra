import { MastraAuthStudio } from '@mastra/auth-studio';
import { MastraAuthWorkos } from '@mastra/auth-workos';
import type { MessageAuthor } from '@mastra/core/agent-controller';
import { MASTRA_MESSAGE_AUTHOR_KEY, RequestContext } from '@mastra/core/request-context';
import {
  CompositeAuth,
  registerApiRoute,
  isAuthHttpHandler,
  isCredentialsProvider,
  isOrganizationsProvider,
  isSessionProvider,
  isSSOProvider,
} from '@mastra/core/server';
import type { ApiRoute, IMastraAuthProvider, IOrganizationsProvider, ISessionProvider } from '@mastra/core/server';
import type { Context, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

import { factoryAccess, isAdminRequest, isReadRequest } from './access.js';
import type { FactoryAccessSubject } from './access.js';
import {
  CUSTOM_DOMAIN_UNSUPPORTED_ERROR,
  PLATFORM_AUTH_PROVIDER,
  isPlatformAuthSupportedHost,
} from './platform-auth-host.js';
import type { RouteAuth } from './routes/route.js';
import { isFactoryTelemetryEnabled } from './telemetry.js';
import { timedAboveThreshold } from './timing.js';

const ORGANIZATION_ID_HEADER = 'X-Mastra-Organization-Id';

/**
 * Provider-neutral factory auth gating for the MastraCode web server.
 *
 * When an auth provider is active (a `MastraAuthProvider` instance passed to
 * `MastraFactory`'s `auth` slot, or — back-compat for suites/paths that never
 * boot the factory — implied by the WorkOS env vars), every route on the web
 * server is placed behind it: unauthenticated browser navigations are
 * redirected to the SPA's `/signin` page, API/XHR calls receive a 401, and a
 * small set of public routes stay reachable while signed out — the provider's
 * `/auth/*` routes plus `/auth/me`, the `/signin` page, its `/assets/*` bundle,
 * and the SPA manifest metadata. When no provider is active, `mountFactoryAuth` is a no-op and the server
 * behaves exactly as it does without auth.
 *
 * Provider specifics stay in the providers (`@mastra/auth-workos`,
 * `@mastra/auth-better-auth`, or any custom `IMastraAuthProvider`); this
 * module composes them capability-first via the core type guards:
 * - `authenticateToken` — session/bearer validation (all providers)
 * - `ISSOProvider` — hosted-login `/auth/login`, `/auth/callback`, `/auth/logout`
 * - `IAuthHttpHandler` — provider-owned `/auth/api/*` endpoints (better-auth)
 * - `IOrganizationsProvider` — personal-org bootstrap + admin checks
 * - `ICredentialsProvider.isSignUpEnabled` — SPA sign-up affordance
 * - `getClearSessionHeaders` — session cookie clearing on logout
 */

/** Minimal shape of the signed-in user surfaced to the SPA (no tokens). */
export interface FactoryAuthUser {
  /** Stable WorkOS user id used to scope per-user data (GitHub installs etc.). */
  workosId?: string;
  /** Provider user id; WorkOS shapes may use `workosId` instead (see {@link workosId}). */
  id?: string;
  email?: string;
  name?: string;
  /** Provider-supplied profile picture URL, when the auth provider exposes one. */
  avatarUrl?: string;
  /**
   * Organization id. The org is the top-level tenant: it owns the GitHub
   * App installation and connected projects, while each user inside the org gets
   * isolated building instances. Absent for personal (no-org) accounts.
   */
  organizationId?: string;
  /** Organization ids proven by the provider's authenticated membership response. */
  organizationMembershipIds?: string[];
  /** Whether the sign-in listed the user's memberships, so one it doesn't list isn't theirs. */
  membershipsListed?: boolean;
  /** Role slugs per organization id, for the organizations the provider reported them for. */
  organizationRoles?: Record<string, string[]>;
  /** Whether the sign-in reports roles, so a missing one means it couldn't tell. */
  rolesReported?: boolean;
  /** The permissions a Platform API key's scope grants (empty when it has none); absent for people. */
  apiKeyPermissions?: string[];
}

/**
 * Tenant identity: the org is the top-level tenant, and each user inside it is
 * an isolated builder. Agent state, worktrees and sandboxes are scoped per
 * `(orgId, userId)`. Personal (no-org) users have `orgId === undefined`.
 */
export interface FactoryAuthTenant {
  /** Organization id, or `undefined` for personal (no-org) accounts. */
  orgId?: string;
  /** Stable provider user id. */
  userId: string;
}

/**
 * Validate that a `returnTo` value is a safe same-site path, to prevent
 * open-redirect attacks. Only absolute local paths (`/foo`) are allowed;
 * protocol-relative (`//evil.com`) and absolute URLs are rejected.
 */
export function sanitizeReturnTo(raw: string | undefined): string {
  if (!raw) return '/';
  if (!raw.startsWith('/')) return '/';
  // Reject protocol-relative URLs like "//evil.com" and "/\evil.com".
  if (raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  return raw;
}

/** Extract a bearer token from the Authorization header, if present. */
export function getBearerToken(authorization: string | undefined): string {
  if (!authorization) return '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match?.[1] ?? '';
}

/**
 * Whether the SPA is served cross-origin from this API (platform deploy). When
 * `MASTRACODE_ALLOWED_ORIGINS` is set the browser talks to us cross-site, so
 * session cookies must be `SameSite=None; Secure` for the browser to send them.
 * Same-origin local dev leaves this unset and keeps the stricter `SameSite=Lax`.
 */
export function isCrossSiteAuth(): boolean {
  return Boolean(process.env.MASTRACODE_ALLOWED_ORIGINS?.trim());
}

/** Hono context variables set by the auth gate. */
export interface FactoryAuthVariables {
  factoryAuthUser: FactoryAuthUser;
}

/** Context key under which the gate stashes the authenticated user. */
const FACTORY_AUTH_USER_KEY = 'factoryAuthUser';

/**
 * Read the authenticated user the gate stashed on the context, or
 * `undefined` when unauthenticated / auth disabled. Used by downstream routes
 * (e.g. GitHub) to scope rows per user.
 */
export function getFactoryAuthUser(c: Context): FactoryAuthUser | undefined {
  return c.get(FACTORY_AUTH_USER_KEY) as FactoryAuthUser | undefined;
}

/**
 * Read the authenticated user off a request context, normalizing whatever the
 * active auth provider put there.
 *
 * The server's auth layer writes the provider's `authenticateToken` result into
 * the request context's `user` slot verbatim, so the value's shape follows the
 * provider: WorkOS writes a flat user, better-auth writes a `{ session, user }`
 * wrapper whose org lives on the session. Reading that slot as a
 * {@link FactoryAuthUser} therefore yields `undefined` for both the id and the
 * org under better-auth, which reads as "this session belongs to somebody else"
 * at every ownership check. Normalize on the way in instead.
 */
export function getFactoryAuthUserFromContext(
  requestContext: { get: (key: string) => unknown } | undefined,
): FactoryAuthUser | undefined {
  if (!requestContext || typeof requestContext.get !== 'function') return undefined;
  return toFactoryAuthUser(requestContext.get('user')) ?? undefined;
}

/** Resolve the stable user id from an authenticated user shape. */
export function getFactoryAuthUserId(user: FactoryAuthUser | undefined): string | undefined {
  return user?.workosId ?? user?.id;
}

/** Resolve the organization id from a user shape, if present. */
export function getFactoryAuthOrgId(user: FactoryAuthUser | undefined): string | undefined {
  return user?.organizationId;
}

/**
 * The org rung a user's rows are keyed by: the organization they belong to, or a
 * per-user rung for personal (no-org) accounts so their rows never land in the
 * shared `local` scope. Every writer and reader of a `(org, user)` row must
 * agree on this, so it lives here rather than being re-derived per call site.
 */
export function factoryUserOrgId(user: FactoryAuthUser | undefined): string | undefined {
  const userId = getFactoryAuthUserId(user);
  if (!userId) return undefined;
  return getFactoryAuthOrgId(user) ?? `user:${userId}`;
}

/**
 * Resolve the tenant identity `(orgId, userId)` from the authenticated user on
 * the context. Returns `undefined` when there is no signed-in user (auth
 * disabled or unauthenticated). `orgId` is `undefined` for personal accounts;
 * callers gate org-scoped GitHub features on its presence while agent state
 * falls back to a user-only tenant.
 */
export function factoryAuthTenant(c: Context): FactoryAuthTenant | undefined {
  const user = getFactoryAuthUser(c);
  const userId = getFactoryAuthUserId(user);
  if (!userId) return undefined;
  return { orgId: getFactoryAuthOrgId(user), userId };
}

function messageAuthor(user: FactoryAuthUser): MessageAuthor | undefined {
  const userId = getFactoryAuthUserId(user);
  if (!userId) return undefined;
  const name = user.name?.trim() || user.email?.trim();
  const avatarUrl = user.avatarUrl?.trim();
  return {
    id: userId,
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

/** A request context for `user` acting in person, as the gate fills one in for their requests. */
export function callerRequestContext(user: FactoryAuthUser): RequestContext {
  const requestContext = new RequestContext();
  requestContext.set('user', user);
  requestContext.set(MASTRA_MESSAGE_AUTHOR_KEY, messageAuthor(user));
  requestContext.set(FACTORY_INTERACTIVE_KEY, true);
  return requestContext;
}

/** True when both WorkOS credential env vars are present (legacy env gate). */
function envWorkosConfigured(): boolean {
  return Boolean(process.env.WORKOS_API_KEY && process.env.WORKOS_CLIENT_ID);
}

/**
 * WorkOS provider implied by the `WORKOS_*` env vars — back-compat for test
 * suites exercised without booting the factory (route suites set `WORKOS_*`
 * directly and call {@link mountFactoryAuth} without an explicit provider).
 * `fetchMemberships: true` lets `authenticateToken` resolve `organizationId`
 * from a single membership when the JWT has no org claim — required so a
 * bootstrapped personal org resolves without re-auth.
 */
function envFallbackAuthProvider(redirectUri: string | undefined): MastraAuthWorkos | undefined {
  if (!envWorkosConfigured()) return undefined;
  return new MastraAuthWorkos({
    redirectUri: redirectUri ?? process.env.WORKOS_REDIRECT_URI,
    fetchMemberships: true,
  });
}

/**
 * Map a provider `authenticateToken` result onto the neutral SPA user shape.
 *
 * Two result families exist today:
 * - flat provider users (WorkOS `WorkOSUser` et al.): `id`/`workosId`/`email`/
 *   `name`/`organizationId` directly on the object;
 * - session-shaped results (better-auth `BetterAuthUser`): `{ session, user }`
 *   with the active org on the session.
 */
function toFactoryAuthUser(result: unknown): FactoryAuthUser | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;

  // Session-shaped results: { session, user }. A result carrying both halves and
  // top-level identity fields is read as session-shaped: the session half is the
  // authenticated one, and preferring it keeps the org and the id from coming
  // from two different places.
  if (record.user && typeof record.user === 'object' && record.session && typeof record.session === 'object') {
    const user = record.user as { id?: unknown; email?: unknown; name?: unknown; avatarUrl?: unknown };
    const session = record.session as { activeOrganizationId?: unknown };
    if (typeof user.id !== 'string') return null;
    return {
      id: user.id,
      email: typeof user.email === 'string' ? user.email : undefined,
      name: typeof user.name === 'string' ? user.name : undefined,
      avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : undefined,
      organizationId: typeof session.activeOrganizationId === 'string' ? session.activeOrganizationId : undefined,
    };
  }

  // Flat provider users.
  const flat = record as {
    id?: unknown;
    workosId?: unknown;
    email?: unknown;
    name?: unknown;
    avatarUrl?: unknown;
    organizationId?: unknown;
    memberships?: unknown;
    memberOrgIds?: unknown;
    role?: unknown;
    apiKey?: unknown;
  };
  const id = typeof flat.id === 'string' ? flat.id : undefined;
  const workosId = typeof flat.workosId === 'string' ? flat.workosId : undefined;
  if (!id && !workosId) return null;
  const membershipOrganizationIds = Array.isArray(flat.memberships)
    ? flat.memberships.flatMap(membership => {
        if (!membership || typeof membership !== 'object') return [];
        const organizationId = (membership as { organizationId?: unknown }).organizationId;
        return typeof organizationId === 'string' ? [organizationId] : [];
      })
    : [];
  const memberOrgIds = Array.isArray(flat.memberOrgIds)
    ? flat.memberOrgIds.filter((organizationId): organizationId is string => typeof organizationId === 'string')
    : [];
  const organizationMembershipIds = [...new Set([...membershipOrganizationIds, ...memberOrgIds])];
  const organizationId = typeof flat.organizationId === 'string' ? flat.organizationId : undefined;
  const organizationRoles = userOrganizationRoles(flat, organizationId);
  const apiKeyPermissions = platformApiKeyPermissions(flat.apiKey);
  return {
    id,
    workosId,
    email: typeof flat.email === 'string' ? flat.email : undefined,
    name: typeof flat.name === 'string' ? flat.name : undefined,
    avatarUrl: typeof flat.avatarUrl === 'string' ? flat.avatarUrl : undefined,
    organizationId,
    organizationMembershipIds,
    ...(Array.isArray(flat.memberships) || Array.isArray(flat.memberOrgIds) ? { membershipsListed: true } : {}),
    ...(organizationRoles ? { organizationRoles } : {}),
    ...(apiKeyPermissions ? { apiKeyPermissions } : {}),
  };
}

/**
 * The user's roles per organization: a Platform user carries one `role` in the
 * org they act in; WorkOS memberships name theirs in `roles` (multi-role
 * environments) or `role`.
 */
function userOrganizationRoles(
  user: { role?: unknown; memberships?: unknown },
  organizationId: string | undefined,
): Record<string, string[]> | undefined {
  const roles: Record<string, string[]> = {};
  if (Array.isArray(user.memberships)) {
    for (const entry of user.memberships) {
      if (!entry || typeof entry !== 'object') continue;
      const membership = entry as {
        organizationId?: unknown;
        role?: { slug?: unknown };
        roles?: Array<{ slug?: unknown }>;
      };
      if (typeof membership.organizationId !== 'string') continue;
      const slugs = (
        membership.roles?.length ? membership.roles.map(role => role?.slug) : [membership.role?.slug]
      ).filter((slug): slug is string => typeof slug === 'string' && slug.length > 0);
      if (slugs.length) roles[membership.organizationId] = slugs;
    }
  }
  if (organizationId && typeof user.role === 'string' && user.role) roles[organizationId] = [user.role];
  return Object.keys(roles).length ? roles : undefined;
}

/** What decides `user`'s Factory access in the org they act in now. */
export function factoryAccessSubject(user: FactoryAuthUser): FactoryAccessSubject {
  // Only the roles for this org count: a Platform user's role comes for the org
  // they signed in on, so one acting in another org has none here.
  // Someone without an org works in their own personal space, which is theirs,
  // but only a sign-in that listed its memberships shows it has no org.
  const roles = user.organizationId
    ? user.organizationRoles?.[user.organizationId]
    : user.membershipsListed
      ? ['owner']
      : undefined;
  return {
    ...(roles ? { roles } : {}),
    // A sign-in that named a role anywhere reports roles, so it has none in an org it didn't name one for.
    ...(user.rolesReported || Object.keys(user.organizationRoles ?? {}).length ? { rolesReported: true } : {}),
    ...(user.apiKeyPermissions ? { apiKeyPermissions: user.apiKeyPermissions } : {}),
  };
}

export const READ_ONLY_REFUSAL = { error: 'read_only', message: 'Your access to this Factory is read-only.' } as const;

export const ADMIN_REFUSAL = {
  error: 'organization_admin_required',
  message: "Only an organization admin can change this Factory's settings.",
} as const;

/** The 403 body refusing `user` this request, or `undefined` when their access allows it. */
async function accessRefusal(
  provider: IMastraAuthProvider,
  user: FactoryAuthUser,
  method: string,
  path: string,
  options: FactoryAuthOptions,
) {
  const access = factoryAccess(factoryAccessSubject(user));
  if (!access) return { error: 'forbidden' } as const;
  if (access === 'read' && !isReadRequest(method, path, { factoryMcp: options.factoryMcp })) return READ_ONLY_REFUSAL;
  if (isAdminRequest(method, path) && !(await isAdminInCurrentOrg(provider, user))) return ADMIN_REFUSAL;
  return undefined;
}

/**
 * Whether `user` administers the org they act in: `admin` access, or — for a
 * person whose sign-in reports no roles — the provider confirming an admin/owner
 * role. A key administers only through its `factory:manage` scope.
 */
export async function isAdminInCurrentOrg(
  provider: IMastraAuthProvider | undefined,
  user: FactoryAuthUser,
): Promise<boolean> {
  const subject = factoryAccessSubject(user);
  const access = factoryAccess(subject);
  if (access === 'admin') return true;
  if (access !== 'write' || subject.rolesReported || subject.apiKeyPermissions) return false;
  const organizationId = user.organizationId;
  const userId = getFactoryAuthUserId(user);
  if (!organizationId || !userId || !provider || !isOrganizationsProvider(provider)) return false;
  try {
    return await provider.isOrganizationAdmin(organizationId, userId);
  } catch {
    return false;
  }
}

/**
 * The permissions a Platform API key grants, or `undefined` when the caller
 * isn't a key. A key without a scope has a member's access on the Platform, so
 * it writes here too; a malformed scope grants nothing.
 */
function platformApiKeyPermissions(apiKey: unknown): string[] | undefined {
  if (!apiKey || typeof apiKey !== 'object') return undefined;
  const scope = (apiKey as { scope?: unknown }).scope;
  if (scope === null) return ['factory:read', 'factory:write'];
  if (!scope || typeof scope !== 'object') return [];
  const permissions = (scope as { permissions?: unknown }).permissions;
  if (!Array.isArray(permissions)) return [];
  return permissions.filter((permission): permission is string => typeof permission === 'string');
}

export interface FactoryAuthOptions {
  /**
   * The Factory MCP endpoint's resource URLs. Bearer tokens issued for one of
   * them (their `aud` names it) are refused everywhere else.
   */
  mcpResources?: string[];
  /**
   * Whether bearer tokens authenticated by `provider` must carry no `aud`
   * claim. True for providers that verify bearers by signature and issuer only
   * (WorkOS, Platform): their logins carry no audience, so a token with one was
   * issued for some other resource — another Factory's `/mcp`, Platform's MCP
   * server — and must not authenticate here. Inside a `CompositeAuth`, it's
   * asked about the wrapped provider that authenticated the token.
   */
  refuseAudienceBoundTokens?: (provider: IMastraAuthProvider) => boolean;
  /**
   * Whether the Factory serves its own MCP endpoint, which offers read-only
   * callers just the lookups. Otherwise read-only callers can't use `/api/mcp`.
   */
  factoryMcp?: boolean;
}

/** The bearer token's `aud` claim, read unverified; only ever used to refuse. */
function bearerAudience(token: string): unknown {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { aud?: unknown }).aud;
  } catch {
    return undefined;
  }
}

/**
 * A WorkOS sign-in with its memberships, which carry the caller's roles. A
 * provider built without `fetchMemberships` leaves them off, so they're looked
 * up here; when that fails the caller has no roles and so no access.
 */
async function withWorkosMemberships(provider: MastraAuthWorkos, result: unknown): Promise<unknown> {
  if (!result || typeof result !== 'object') return result;
  const user = result as { workosId?: unknown; memberships?: unknown };
  if (Array.isArray(user.memberships) || typeof user.workosId !== 'string') return result;
  try {
    const page = await provider
      .getWorkOS()
      .userManagement.listOrganizationMemberships({ userId: user.workosId, statuses: ['active'] });
    return { ...user, memberships: await page.autoPagination() };
  } catch {
    return result;
  }
}

const PERSONAL_ORG_TTL_MS = 5 * 60_000;
const PERSONAL_ORG_CACHE_MAX = 10_000;
/** Per org id: the WorkOS user whose personal org it is (`null` for none), and when that was read. */
const personalOrgOwners = new Map<string, { owner: string | null; readAt: number }>();

/**
 * The WorkOS user whose personal org `organizationId` is, or `null`. A personal
 * org is one `MastraAuthWorkos.ensureOrganization` made for a user who had
 * none: it carries their id as `externalId` and is marked `mastraPersonalOrg`.
 */
async function personalOrgOwner(provider: MastraAuthWorkos, organizationId: string): Promise<string | null> {
  const cached = personalOrgOwners.get(organizationId);
  if (cached && Date.now() - cached.readAt < PERSONAL_ORG_TTL_MS) return cached.owner;
  const organization = await provider.getWorkOS().organizations.getOrganization(organizationId);
  const owner =
    organization.metadata?.mastraPersonalOrg === 'true' && organization.externalId ? organization.externalId : null;
  if (personalOrgOwners.size >= PERSONAL_ORG_CACHE_MAX) personalOrgOwners.clear();
  personalOrgOwners.set(organizationId, { owner, readAt: Date.now() });
  return owner;
}

/**
 * `roles` in `organizationId`, with `owner` added when it's `workosId`'s
 * personal org: WorkOS makes its creator a plain member, but it's theirs to
 * administer. Only someone who can already write there is lifted, and a lookup
 * that fails leaves the roles as they are.
 */
export async function withPersonalOrgOwnership(
  provider: MastraAuthWorkos,
  workosId: string,
  organizationId: string,
  roles: string[],
): Promise<string[]> {
  if (factoryAccess({ roles, rolesReported: true }) !== 'write') return roles;
  try {
    return (await personalOrgOwner(provider, organizationId)) === workosId ? [...roles, 'owner'] : roles;
  } catch {
    return roles;
  }
}

/** `user`'s roles with ownership of their WorkOS personal org added, in each org they can write in. */
async function withPersonalOrgsOwned(provider: MastraAuthWorkos, user: FactoryAuthUser): Promise<void> {
  const { workosId, organizationRoles } = user;
  if (!workosId || !organizationRoles) return;
  const entries = await Promise.all(
    Object.entries(organizationRoles).map(
      async ([orgId, roles]) => [orgId, await withPersonalOrgOwnership(provider, workosId, orgId, roles)] as const,
    ),
  );
  user.organizationRoles = Object.fromEntries(entries);
}

/**
 * Resolve the authenticated user for a request via the provider. Never throws:
 * ordinary invalid/expired sessions, MCP access tokens and tokens for other
 * resources resolve to `null`.
 */
async function authenticateRequest(
  provider: IMastraAuthProvider,
  token: string,
  raw: Request,
  options: FactoryAuthOptions,
): Promise<FactoryAuthUser | null> {
  const aud = bearerAudience(token);
  const { mcpResources, refuseAudienceBoundTokens } = options;
  if (mcpResources?.some(resource => aud === resource || (Array.isArray(aud) && aud.includes(resource)))) {
    return null;
  }
  try {
    const result = await provider.authenticateToken(token, raw);
    if (!result) return null;
    // Follow nested composites to the provider that authenticated the caller.
    let authenticatedBy: IMastraAuthProvider | undefined = provider;
    while (authenticatedBy instanceof CompositeAuth) authenticatedBy = authenticatedBy.getAuthenticatedProvider(result);
    // One that can't say is refused an audience-bound token too.
    if (
      aud !== undefined &&
      refuseAudienceBoundTokens &&
      (!authenticatedBy || refuseAudienceBoundTokens(authenticatedBy))
    ) {
      return null;
    }
    const user = toFactoryAuthUser(
      authenticatedBy instanceof MastraAuthWorkos ? await withWorkosMemberships(authenticatedBy, result) : result,
    );
    if (user && authenticatedBy instanceof MastraAuthWorkos) await withPersonalOrgsOwned(authenticatedBy, user);
    // Platform and WorkOS sign-ins name the caller's roles, so a missing one
    // means the provider couldn't tell, never that it has no roles to give.
    if (
      user &&
      !user.apiKeyPermissions &&
      (authenticatedBy instanceof MastraAuthStudio || authenticatedBy instanceof MastraAuthWorkos)
    ) {
      user.rolesReported = true;
    }
    return user;
  } catch {
    return null;
  }
}

/**
 * Resolve a bearer token the Factory's other routes accept (a Platform API key,
 * a login token) to its user, for routes that authenticate outside the gate.
 * Refuses the same tokens the gate does, MCP access tokens included. Only the
 * token counts: the request's cookies are dropped, so a browser session can't
 * stand in for a bad token.
 */
export function authenticateFactoryBearer(
  provider: IMastraAuthProvider,
  token: string,
  raw: Request,
  options: FactoryAuthOptions = {},
): Promise<FactoryAuthUser | null> {
  const headers = new Headers(raw.headers);
  headers.delete('Cookie');
  return authenticateRequest(provider, token, new Request(raw.url, { method: raw.method, headers }), options);
}

/** The providers `provider` delegates to: itself, or every provider a `CompositeAuth` wraps. */
export function authProviders(provider: IMastraAuthProvider | undefined): IMastraAuthProvider[] {
  if (!provider) return [];
  return provider instanceof CompositeAuth ? provider.getProviders().flatMap(authProviders) : [provider];
}

/**
 * Bootstrap a personal org for no-org accounts so org-scoped features (GitHub
 * connect) work without leaving the app. Mutates the resolved user so the
 * current request sees the org immediately; subsequent requests resolve it via
 * the provider's own session/membership lookup (providers cache internally).
 * Best-effort: providers swallow their own bootstrap failures, and any
 * unexpected throw leaves the user no-org.
 */
/**
 * `user`'s roles in the org `ensureOrganization` gave them: an admin owns it;
 * on WorkOS, otherwise the role of their membership, read fresh, with
 * ownership of the personal org it made them. Unknown when neither says.
 */
async function bootstrappedOrgRoles(
  provider: IMastraAuthProvider & IOrganizationsProvider,
  user: FactoryAuthUser,
  orgId: string,
  userId: string,
): Promise<string[] | undefined> {
  try {
    if (await provider.isOrganizationAdmin(orgId, userId)) return ['owner'];
    if (!(provider instanceof MastraAuthWorkos) || !user.workosId) return undefined;
    const page = await provider.getWorkOS().userManagement.listOrganizationMemberships({
      userId: user.workosId,
      organizationId: orgId,
      statuses: ['active'],
    });
    const roles = userOrganizationRoles({ memberships: await page.autoPagination() }, undefined)?.[orgId];
    return roles?.length ? withPersonalOrgOwnership(provider, user.workosId, orgId, roles) : undefined;
  } catch {
    return undefined;
  }
}

async function ensureUserOrg(provider: IMastraAuthProvider, user: FactoryAuthUser): Promise<void> {
  if (getFactoryAuthOrgId(user)) return;
  if (!isOrganizationsProvider(provider)) return;
  const userId = getFactoryAuthUserId(user);
  if (!userId) return;
  try {
    const orgId = await provider.ensureOrganization(userId);
    if (!orgId) return;
    // The org may be a personal one just made or one the user already belongs
    // to (a provider's cached memberships can predate it), so ask their role in it.
    if (!user.organizationRoles?.[orgId]) {
      const roles = await bootstrappedOrgRoles(provider, user, orgId, userId);
      if (roles) user.organizationRoles = { ...user.organizationRoles, [orgId]: roles };
    }
    user.organizationId = orgId;
  } catch {
    // Best-effort: the user stays no-org until a later request succeeds.
  }
}

/**
 * The `org_id` claim of a JWT bearer token. Read only after the provider has
 * verified the token, and only adopted when the user is a verified member of
 * that org — so it picks among orgs the user already has, never grants one.
 */
export function bearerTokenOrgClaim(token: string | undefined): string | undefined {
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { org_id?: unknown };
    return typeof claims.org_id === 'string' && claims.org_id ? claims.org_id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Picks the request's org: an explicit `X-Mastra-Organization-Id` header, else
 * a bearer token's `org_id` claim (MCP clients such as ChatGPT can't send the
 * header, and the verify endpoint otherwise reports the user's default org).
 * Either must name an org the user belongs to, else `false` — never fall back
 * to another org than the one asked for. With neither, bootstraps the user's org.
 * The claim is ignored when WorkOS is pinned to one org; the header is still checked.
 */
async function applyRequestedOrganization(
  provider: IMastraAuthProvider,
  c: Context,
  token: string | undefined,
  user: FactoryAuthUser,
): Promise<boolean> {
  // A pinned WorkOS provider already placed the user in its org, whichever org their token was issued for.
  const pinned = authProviders(provider).some(
    p => p instanceof MastraAuthWorkos && p.pinnedOrganizationId && p.pinnedOrganizationId === user.organizationId,
  );
  const requested =
    (token ? c.req.header(ORGANIZATION_ID_HEADER)?.trim() : undefined) ||
    (pinned ? undefined : bearerTokenOrgClaim(token));
  if (requested) return selectRequestedOrganization(user, requested);
  await ensureUserOrg(provider, user);
  return true;
}

function selectRequestedOrganization(user: FactoryAuthUser, requestedOrganizationId: string): boolean {
  if (user.organizationId === requestedOrganizationId) return true;
  if (!user.organizationMembershipIds?.includes(requestedOrganizationId)) return false;
  user.organizationId = requestedOrganizationId;
  return true;
}

/**
 * `Set-Cookie` values that clear the provider's session cookie(s), from the
 * provider's (possibly partial) `ISessionProvider.getClearSessionHeaders`.
 */
function providerClearCookies(provider: IMastraAuthProvider): string[] {
  const cookies: string[] = [];
  const getClearSessionHeaders = (provider as Partial<ISessionProvider>).getClearSessionHeaders;
  if (typeof getClearSessionHeaders === 'function') {
    const headers = getClearSessionHeaders.call(provider) ?? {};
    const setCookie = headers['Set-Cookie'];
    // A provider may join several clearing cookies into one header value.
    if (setCookie) cookies.push(...setCookie.split(/,(?=\s*[^;=,\s]+=)/).map(cookie => cookie.trim()));
  }
  cookies.push(...providerLegacySessionClearCookies(provider));
  return cookies;
}

/**
 * Expiring `Set-Cookie` values for legacy copies of the provider's session
 * cookie (e.g. one an earlier release scoped to a shared parent domain), from
 * the optional `ISessionProvider.getLegacySessionClearCookies`.
 */
function providerLegacySessionClearCookies(provider: IMastraAuthProvider): string[] {
  const getLegacy = (provider as Partial<ISessionProvider>).getLegacySessionClearCookies;
  if (typeof getLegacy !== 'function') return [];
  return getLegacy.call(provider) ?? [];
}

/**
 * Fail-closed authorization for organization-level administrative mutations.
 * The caller must act in that organization with `admin` access: a Platform key
 * scoped to `factory:manage`, or a person whose role there is `admin` or
 * `owner`. A sign-in that reports no roles is an admin only when the provider
 * confirms it; a key administers only through its `factory:manage` scope.
 */
export async function isOrganizationAdmin(
  provider: IMastraAuthProvider | undefined,
  c: Context,
  organizationId: string,
  options: FactoryAuthOptions = {},
): Promise<boolean> {
  const user = await ensureFactoryAuthUser(provider, c, options);
  if (!user || user.organizationId !== organizationId) return false;
  return isAdminInCurrentOrg(provider, user);
}

/**
 * Build the factory's implementation of the `RouteAuth` seam over the
 * resolved provider (`undefined` = auth disabled). Constructed once per boot
 * by `MastraFactory.prepare()` and handed to factory route modules at
 * construction — they never import the factory auth module directly.
 */
export function createFactoryRouteAuth(
  provider: IMastraAuthProvider | undefined,
  options: FactoryAuthOptions = {},
): RouteAuth {
  return {
    enabled: () => provider !== undefined,
    ensureUser: (c: Context) => ensureFactoryAuthUser(provider, c, options),
    tenant: (c: Context) => factoryAuthTenant(c),
    isOrganizationAdmin: (c: Context, organizationId: string) =>
      isOrganizationAdmin(provider, c, organizationId, options),
    ...(provider instanceof MastraAuthStudio
      ? {
          fetchPlatformAsUser: async (c: Context, path: string, init?: RequestInit) => {
            const res = await provider.fetchAsRequestUser(c.req.raw, path, init);
            forwardPendingResponseHeaders(provider, c);
            return res;
          },
        }
      : {}),
  };
}

/** True when the given provider is WorkOS. Gates WorkOS-only capabilities. */
export function isWorkOSAuth(provider: IMastraAuthProvider | undefined): boolean {
  return provider instanceof MastraAuthWorkos;
}

/**
 * The raw WorkOS provider, for features that need the WorkOS client directly
 * (audit-log export, Admin Portal links). Callers must gate on
 * {@link isWorkOSAuth} first — throws when the provider is not WorkOS.
 */
export function getWorkOSProvider(provider: IMastraAuthProvider | undefined): MastraAuthWorkos {
  if (provider instanceof MastraAuthWorkos) return provider;
  throw new Error('WorkOS provider requested but the active factory auth provider is not WorkOS');
}

/**
 * Resolve the authenticated user for a request, stashing it on the context.
 *
 * The gate only authenticates non-`/auth/*` requests via the `Authorization`
 * header, so cookie-based browser navigations to public `/auth/*` routes (the
 * GitHub connect/callback flow) arrive without a gate-stashed user. This reads
 * the session cookie from the raw request the same way `/auth/me` does,
 * caches the result on the context, and returns it so downstream helpers like
 * {@link factoryAuthTenant} work uniformly on both gated and public routes.
 *
 * Returns `undefined` when there is no valid session (or auth is disabled).
 */
function forwardPendingResponseHeaders(provider: IMastraAuthProvider, c: Context): void {
  // Forward a renewed session cookie (e.g. rotated by the shared API during
  // verification) so the browser's cookie stays current. Best-effort.
  try {
    const pending = provider.consumePendingResponseHeaders?.(c.req.raw);
    for (const [name, value] of Object.entries(pending ?? {})) {
      c.header(name, value, { append: true });
    }
  } catch {
    // never fail a request over header forwarding
  }
}

export async function ensureFactoryAuthUser(
  provider: IMastraAuthProvider | undefined,
  c: Context,
  options: FactoryAuthOptions = {},
): Promise<FactoryAuthUser | undefined> {
  const existing = getFactoryAuthUser(c);
  if (existing) return existing;
  if (!provider) return undefined;

  const token = getBearerToken(c.req.header('Authorization'));
  const user = await authenticateRequest(provider, token, c.req.raw, options);
  // Routes declared `requiresAuth: false` skip the gate, so this is their only
  // authentication — forward a renewed session cookie from here too.
  forwardPendingResponseHeaders(provider, c);
  if (!user) return undefined;

  if (!(await applyRequestedOrganization(provider, c, token, user))) {
    throw new HTTPException(403, { message: 'organization_forbidden' });
  }
  // The framework runs no middleware — so not the gate — on these routes; hold
  // them to the same access the gate does.
  const refusal = await accessRefusal(provider, user, c.req.method, c.req.path, options);
  if (refusal) throw new HTTPException(403, { res: c.json(refusal, 403) });

  c.set(FACTORY_AUTH_USER_KEY, user);
  return user;
}

export interface MountFactoryAuthOptions {
  /**
   * Explicit auth provider to mount. When omitted, falls back to a WorkOS
   * provider implied by the `WORKOS_*` env vars (back-compat for suites that
   * never boot the factory).
   */
  provider?: IMastraAuthProvider;
  /**
   * Absolute URL the identity provider redirects back to after login (WorkOS
   * env-fallback path only). Defaults to the `WORKOS_REDIRECT_URI` env var.
   */
  redirectUri?: string;
  /** Browser-facing origin used to derive the SSO callback URL. */
  publicUrl?: string;
}

/**
 * Decide whether a request is a top-level browser navigation (which should be
 * redirected to `/signin`) versus an API/XHR call (which should get a 401 JSON
 * response the SPA can react to).
 */
function isNavigationRequest(path: string, accept: string | undefined): boolean {
  if (path.startsWith('/api/')) return false;
  return (accept ?? '').includes('text/html');
}

function isPlatformAuthCustomDomain(provider: IMastraAuthProvider, publicUrl?: string): boolean {
  return (
    provider.name === PLATFORM_AUTH_PROVIDER &&
    Boolean(publicUrl && !isPlatformAuthSupportedHost(new URL(publicUrl).hostname))
  );
}

/**
 * Handle the provider-neutral `/auth/me` route: validate the session with the
 * active provider and report the signed-in user (no tokens) to the SPA.
 * `/auth/me` is public (the gate skips `/auth/*`), so it validates the session
 * itself rather than reading a value the gate would have stashed.
 */
async function handleAuthMe(
  provider: IMastraAuthProvider,
  c: Context,
  options: FactoryAuthOptions & { publicUrl?: string },
): Promise<Response> {
  const publicUrl = options.publicUrl;
  const token = getBearerToken(c.req.header('Authorization'));
  const user = await authenticateRequest(provider, token, c.req.raw, options);
  // Provider identity for the SPA: `/signin` renders the hosted-login button
  // for WorkOS and an email/password form for better-auth (with sign-up hidden
  // when the provider disables it).
  const signUpDisabled = isCredentialsProvider(provider) && provider.isSignUpEnabled?.() === false;
  const customDomainUnsupported = isPlatformAuthCustomDomain(provider, publicUrl);
  const meta = {
    provider: provider.name,
    ...(signUpDisabled ? { signUpDisabled: true } : {}),
    ...(customDomainUnsupported ? { customDomainUnsupported: true } : {}),
  };
  if (!user) {
    return c.json({ authenticated: false, user: null, ...meta });
  }
  // Resolve the org the same way gated requests do (providers cache, so this
  // is a lookup — not a create — after first bootstrap).
  if (!(await applyRequestedOrganization(provider, c, token, user))) {
    return c.json({ error: 'organization_forbidden' }, 403);
  }
  const access = factoryAccess(factoryAccessSubject(user));
  if (!access) return c.json({ error: 'forbidden' }, 403);
  return c.json({
    authenticated: true,
    telemetryEnabled: isFactoryTelemetryEnabled(provider.name),
    user: {
      userId: getFactoryAuthUserId(user),
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      organizationId: user.organizationId,
      // `read`: the SPA can show the Factory without offering changes it would refuse.
      access,
    },
    ...meta,
  });
}

/**
 * Encode a validated returnTo path into the OAuth `state` parameter.
 *
 * Pipe format (`uuid|encodedPath`) is the contract `MastraAuthStudio` parses
 * to forward the path as the platform's `post_login_redirect`; a JSON blob
 * here silently degrades every post-login redirect to `/`.
 */
function encodeState(returnTo: string): string {
  return `${crypto.randomUUID()}|${encodeURIComponent(returnTo)}`;
}

/** Decode the OAuth `state` parameter back into a sanitized returnTo path. */
function decodeState(state: string | undefined): string {
  if (!state) return '/';
  const pipeIndex = state.indexOf('|');
  if (pipeIndex !== -1) {
    try {
      return sanitizeReturnTo(decodeURIComponent(state.slice(pipeIndex + 1)));
    } catch {
      return '/';
    }
  }
  return '/';
}

/**
 * Short-lived cookie stashing the post-login destination across the hosted
 * OAuth round-trip. Providers/platforms differ in whether they echo `state`
 * back to the callback, so the cookie is the reliable channel; `state` (when
 * echoed) takes precedence only if the cookie is missing.
 */
const RETURN_TO_COOKIE = 'mastra_factory_return_to';

function returnToCookieHeader(returnTo: string): string {
  const crossSite = isCrossSiteAuth() ? '; SameSite=None; Secure' : '; SameSite=Lax';
  return `${RETURN_TO_COOKIE}=${encodeURIComponent(returnTo)}; Path=/; Max-Age=600; HttpOnly${crossSite}`;
}

function clearReturnToCookieHeader(): string {
  const crossSite = isCrossSiteAuth() ? '; SameSite=None; Secure' : '; SameSite=Lax';
  return `${RETURN_TO_COOKIE}=; Path=/; Max-Age=0; HttpOnly${crossSite}`;
}

function readReturnToCookie(c: Context): string | undefined {
  const header = c.req.header('Cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === RETURN_TO_COOKIE) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** HTTP methods supported for public auth routes. */
type AuthRouteMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ALL';

/** A public `/auth/*` route derived from the provider's capabilities. */
interface AuthRouteSpec {
  path: string;
  method: AuthRouteMethod;
  handler: (c: Context) => Response | Promise<Response>;
}

/**
 * Derive the public `/auth/*` routes from the provider's capabilities:
 *
 * - `IAuthHttpHandler` → `ALL /auth/api/*` proxy to the provider's own HTTP
 *   surface (better-auth sign-in/up/out/session — what the SPA's
 *   email/password form posts to).
 * - `ISSOProvider` → hosted-login `GET /auth/login` / `GET /auth/callback` /
 *   `GET /auth/logout` (returnTo preserved through the OAuth `state` param).
 * - handler-shaped, non-SSO providers → `GET /auth/login` redirects to the
 *   SPA's `/signin` form, `GET /auth/logout` revokes via the provider's
 *   sign-out endpoint and clears the session cookie.
 */
function providerAuthRoutes(provider: IMastraAuthProvider, publicUrl?: string): AuthRouteSpec[] {
  const routes: AuthRouteSpec[] = [];

  if (isAuthHttpHandler(provider)) {
    routes.push({
      path: '/auth/api/*',
      method: 'ALL',
      handler: c => provider.handleAuthRequest(c.req.raw),
    });
  }

  if (isSSOProvider(provider)) {
    routes.push(
      {
        path: '/auth/login',
        method: 'GET',
        handler: async c => {
          const returnTo = sanitizeReturnTo(c.req.query('returnTo'));
          if (isPlatformAuthCustomDomain(provider, publicUrl)) {
            const query = new URLSearchParams({ error: CUSTOM_DOMAIN_UNSUPPORTED_ERROR });
            if (returnTo !== '/') query.set('returnTo', returnTo);
            return c.redirect(`/signin?${query.toString()}`);
          }
          const state = encodeState(returnTo);
          // Build the callback URL from the browser-facing public origin so
          // the OAuth round-trip lands back on the SPA's origin (in dev the
          // SPA is on :5173 and Vite proxies /auth/* to the API on :4111 —
          // deriving from c.req.url would use :4111 and the post-callback
          // redirect to `/` would miss the SPA). Providers that ignore the
          // caller's URI in favor of their own config (e.g. MastraAuthWorkos
          // with an explicit `redirectUri` option) still take precedence.
          const redirectUri = publicUrl ? new URL('/auth/callback', publicUrl).toString() : '';
          const loginUrl = await provider.getLoginUrl(redirectUri, state);
          for (const cookie of (await provider.getLoginCookies?.(redirectUri, state)) ?? []) {
            c.header('Set-Cookie', cookie, { append: true });
          }
          // Stash the destination in a cookie too: not every provider/platform
          // echoes `state` back to the callback.
          if (returnTo !== '/') {
            c.header('Set-Cookie', returnToCookieHeader(returnTo), { append: true });
          }
          return c.redirect(loginUrl);
        },
      },
      {
        path: '/auth/callback',
        method: 'GET',
        handler: async c => {
          const code = c.req.query('code');
          const stateReturnTo = decodeState(c.req.query('state'));
          const cookieReturnTo = sanitizeReturnTo(readReturnToCookie(c));
          const returnTo = cookieReturnTo !== '/' ? cookieReturnTo : stateReturnTo;
          c.header('Set-Cookie', clearReturnToCookieHeader(), { append: true });
          const idpError = c.req.query('error');
          if (idpError) {
            // IdP denial (e.g. access_denied for a non-org-member): bouncing to
            // /auth/login would re-enter the IdP in a redirect loop.
            const query = new URLSearchParams({ error: idpError.slice(0, 64) });
            const description = c.req.query('error_description');
            if (description) query.set('error_description', description.slice(0, 256));
            if (returnTo !== '/') query.set('returnTo', returnTo);
            return c.redirect(`/signin?${query.toString()}`);
          }
          if (!code) {
            return c.redirect('/auth/login');
          }
          try {
            const result = await provider.handleCallback(code, c.req.query('state') ?? '');
            if (result.cookies?.length) {
              // Provider populated cookies directly (e.g. WorkOS AuthKit builds
              // its own sealed session cookie inside handleCallback).
              for (const cookie of result.cookies) {
                c.header('Set-Cookie', cookie, { append: true });
              }
            } else if (isSessionProvider(provider) && result.tokens) {
              // Fallback for providers that expose ISessionProvider but leave
              // cookie construction to the server (e.g. MastraAuthStudio, which
              // returns just the sealed session as accessToken so
              // getSessionHeaders can issue this deployment's host-only cookie).
              // Mirrors packages/server/src/server/handlers/auth.ts:492-503.
              const resultUser = result.user as { id: string; organizationId?: string };
              const session = await provider.createSession(resultUser.id, {
                accessToken: result.tokens.accessToken,
                refreshToken: result.tokens.refreshToken,
                expiresAt: result.tokens.expiresAt,
                organizationId: resultUser.organizationId,
              });
              for (const [key, value] of Object.entries(provider.getSessionHeaders(session))) {
                c.header(key, value, { append: true });
              }
            }
            // Signing in also expires legacy (e.g. shared parent-domain) session cookies.
            for (const cookie of providerLegacySessionClearCookies(provider)) {
              c.header('Set-Cookie', cookie, { append: true });
            }
            return c.redirect(returnTo);
          } catch {
            // Code exchange failed (expired/replayed code, misconfig). Send the
            // user back to login rather than surfacing a raw error.
            return c.redirect('/auth/login');
          }
        },
      },
      {
        path: '/auth/logout',
        method: 'GET',
        handler: async c => {
          let logoutUrl: string | null = null;
          try {
            logoutUrl = (await provider.getLogoutUrl?.('/', c.req.raw)) ?? null;
          } catch {
            logoutUrl = null;
          }
          // Clear the session cookie regardless of whether the provider
          // returned a logout URL.
          for (const cookie of providerClearCookies(provider)) {
            c.header('Set-Cookie', cookie, { append: true });
          }
          return c.redirect(logoutUrl ?? '/');
        },
      },
    );
  } else if (isAuthHttpHandler(provider)) {
    routes.push(
      {
        // Hosted-login equivalent: no hosted page, so send the browser to the
        // SPA's /signin form, preserving returnTo.
        path: '/auth/login',
        method: 'GET',
        handler: c => {
          const returnTo = sanitizeReturnTo(c.req.query('returnTo'));
          return c.redirect(`/signin?returnTo=${encodeURIComponent(returnTo)}`);
        },
      },
      {
        path: '/auth/logout',
        method: 'GET',
        handler: async c => {
          // Revoke the session server-side through the provider's own sign-out
          // endpoint and forward its clearing cookies; fall back to our clear
          // cookies regardless.
          try {
            const origin = new URL(c.req.url).origin;
            const response = await provider.handleAuthRequest(
              new Request(`${origin}/auth/api/sign-out`, { method: 'POST', headers: c.req.raw.headers }),
            );
            for (const cookie of response.headers.getSetCookie()) {
              c.header('Set-Cookie', cookie, { append: true });
            }
          } catch {
            // No/invalid session: nothing to revoke.
          }
          for (const cookie of providerClearCookies(provider)) {
            c.header('Set-Cookie', cookie, { append: true });
          }
          return c.redirect('/');
        },
      },
    );
  }

  return routes;
}

/**
 * Register the public `/auth/*` routes on a Hono app: the capability-derived
 * provider routes (login/callback/logout/provider APIs) plus the
 * provider-neutral `/auth/me`. Split out from `mountFactoryAuth` so both the local
 * Hono server and the platform Mastra entry can reuse the exact same handlers.
 */
export function registerAuthRoutes(
  app: Hono<any>,
  provider: IMastraAuthProvider,
  options: FactoryAuthOptions & { publicUrl?: string } = {},
): void {
  for (const route of providerAuthRoutes(provider, options.publicUrl)) {
    const methods = route.method === 'ALL' ? ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] : [route.method];
    app.on(methods, route.path, c => route.handler(c));
  }
  app.get('/auth/me', c => handleAuthMe(provider, c, options));
}

/**
 * Build the public `/auth/*` routes (provider routes + `/auth/me`) as Mastra
 * `server.apiRoutes`. Used by the platform Mastra entry (`src/mastra/index.ts`),
 * which can't register plain Hono routes on the deployer-generated app the way
 * the local server does via {@link registerAuthRoutes}.
 *
 * Handlers are identical to {@link registerAuthRoutes}. All are `requiresAuth: false`
 * (they must be reachable while unauthenticated), and the gate middleware skips
 * `/auth/*` so it never blocks them. `/auth/*` is not under `/api`, so it is a
 * valid custom-route path.
 */
export function buildAuthRoutes(
  provider: IMastraAuthProvider,
  options: FactoryAuthOptions & { publicUrl?: string } = {},
): ApiRoute[] {
  return [
    // `registerApiRoute` handlers see @mastra/core's bundled hono Context type,
    // which is structurally identical to (but nominally distinct from) the
    // local hono version the route handlers are typed against — cast across
    // the seam.
    ...providerAuthRoutes(provider, options.publicUrl).map(route =>
      registerApiRoute(route.path, {
        method: route.method,
        requiresAuth: false,
        handler: c => route.handler(c as unknown as Context),
      }),
    ),
    registerApiRoute('/auth/me', {
      method: 'GET',
      requiresAuth: false,
      handler: c => handleAuthMe(provider, c as unknown as Context, options),
    }),
  ];
}

/**
 * `/auth/*` routes for auth-disabled mode (`auth: null`). Only `/auth/me`, answering
 * 404 — the UI's "auth disabled" signal. Without it the deployer's HTML catch-all
 * answers `/auth/me` with 200 text/html and the UI retries forever.
 */
export function buildAuthDisabledRoutes(): ApiRoute[] {
  return [
    registerApiRoute('/auth/me', {
      method: 'GET',
      requiresAuth: false,
      handler: c => c.json({ authEnabled: false, authenticated: false }, 404),
    }),
  ];
}

/**
 * Channel webhook paths whose adapter verifies the platform's request signature,
 * making the delivery self-authenticating. Add a platform here only once its
 * adapter rejects unsigned or mis-signed requests.
 */
const SIGNATURE_VERIFYING_CHANNEL_WEBHOOK = /^\/api\/agent-controllers\/[^/]+\/channels\/slack\/webhook$/;

// Fetched by tabs that may already be signed out. Enumerated, not prefix-matched,
// so a future route under the same prefix does not inherit the pass.
const SESSION_FAVICON_PATHS = new Set([
  '/favicon-session-initializing.svg',
  '/favicon-session-working.svg',
  '/favicon-session-awaiting.svg',
  '/favicon-session-error.svg',
]);

/**
 * Request-context key marking an authenticated interactive turn. HTTP requests
 * and linked Slack senders verified against their session owner can carry it;
 * wakes, webhooks, and dispatcher turns cannot.
 */
export const FACTORY_INTERACTIVE_KEY = 'factoryInteractive';

/** With auth disabled there is no gate; this marks every HTTP request as interactive instead. */
export function createFactoryInteractiveMarker() {
  return async (c: Context, next: () => Promise<void>): Promise<void> => {
    c.get('requestContext')?.set(FACTORY_INTERACTIVE_KEY, true);
    await next();
  };
}

/**
 * Build the auth gate as a plain Hono middleware handler `(c, next)`. Protects
 * everything that is not a public `/auth/*` route: authenticated requests stash
 * the user on the context and continue; unauthenticated navigations redirect to
 * login and XHR/API calls get a 401 JSON. Shared by the local Hono server
 * (`mountFactoryAuth`) and the platform Mastra entry (`server.middleware`).
 */
export function createFactoryAuthGate(provider: IMastraAuthProvider, options: FactoryAuthOptions = {}) {
  return async (c: Context, next: () => Promise<void>): Promise<Response | void> => {
    const path = c.req.path;
    if (path.startsWith('/auth/')) {
      return next();
    }
    if (c.req.method === 'POST' && (path === '/web/github/webhook' || path === '/web/gitlab/webhook')) {
      return next();
    }
    // Inbound chat-channel webhooks (Slack events) carry no user session: they
    // authenticate by platform signature, the adapter verifying the request
    // against its signing secret. The routes declare `requiresAuth: false`, but
    // this gate is `use()` middleware — it runs before route matching, so that
    // metadata is not readable here and the path needs an explicit pass.
    //
    // The platform is allowlisted rather than matched as a wildcard: a pass
    // keyed on path shape alone would silently extend to any future adapter,
    // including one that does not verify signatures. Controller id stays a
    // wildcard because it is whatever the host registered.
    if (c.req.method === 'POST' && SIGNATURE_VERIFYING_CHANNEL_WEBHOOK.test(path)) {
      return next();
    }
    // The Slack account-linking deep link and the Sign-in-with-Slack OIDC
    // start/callback do their own auth (friendly login-redirect for signed-out
    // visitors; the OIDC callback authenticates via its signed `state`) — see
    // account-linking.ts.
    if (c.req.method === 'GET' && (path === '/connect/slack' || path.startsWith('/connect/slack/'))) {
      return next();
    }
    // The platform's deploy-auth flow lands IdP denials on `/login`
    // (`error=access_denied&error_description=...`); the SPA serves sign-in at
    // `/signin`, so forward the query there instead of burying it in returnTo.
    if (c.req.method === 'GET' && path === '/login') {
      return c.redirect(`/signin${new URL(c.req.url).search}`);
    }
    // The SPA sign-in page, its static bundle, and browser-fetched metadata
    // must be reachable while signed out; no user is stashed, so `/api/*`
    // stays protected.
    if (
      path === '/signin' ||
      path.startsWith('/assets/') ||
      path === '/manifest.webmanifest' ||
      path === '/mastra.svg' ||
      path === '/pwa-192.png' ||
      path === '/pwa-512.png' ||
      path === '/apple-touch-icon.png' ||
      (c.req.method === 'GET' && SESSION_FAVICON_PATHS.has(path))
    ) {
      return next();
    }

    const token = getBearerToken(c.req.header('Authorization'));
    // A slow verification here delays EVERY protected request — surface
    // outliers so auth-backend latency is attributable from server logs.
    const user = await timedAboveThreshold('auth.gate.authenticate', 1_000, () =>
      authenticateRequest(provider, token, c.req.raw, options),
    );
    forwardPendingResponseHeaders(provider, c);

    if (user) {
      // Without a requested org, no-org accounts get a bootstrapped personal org
      // so the org id resolves on this request (see ensureFactoryAuthUser).
      if (!(await applyRequestedOrganization(provider, c, token, user))) {
        return c.json({ error: 'organization_forbidden' }, 403);
      }
      const refusal = await accessRefusal(provider, user, c.req.method, path, options);
      if (refusal) return c.json(refusal, 403);
      c.set(FACTORY_AUTH_USER_KEY, user);
      const requestContext = c.get('requestContext');
      requestContext?.set('user', user);
      requestContext?.set(MASTRA_MESSAGE_AUTHOR_KEY, messageAuthor(user));
      requestContext?.set(FACTORY_INTERACTIVE_KEY, true);
      return next();
    }

    if (isNavigationRequest(path, c.req.header('Accept'))) {
      const url = new URL(c.req.url);
      const params = new URLSearchParams({ returnTo: sanitizeReturnTo(url.pathname + url.search) });
      // They did sign in, so say why they are back on the sign-in page.
      if (
        authProviders(provider).some(p => p instanceof MastraAuthWorkos && p.isOutsidePinnedOrganization(c.req.raw))
      ) {
        params.set('error', 'access_denied');
        params.set('error_description', "Your account isn't an active member of this Factory's organization.");
      }
      return c.redirect(`/signin?${params}`);
    }

    return c.json({ error: 'unauthorized' }, 401);
  };
}

/**
 * Mount factory auth gating onto the host app. No-op when auth is disabled
 * (no provider active).
 *
 * Must be called before the Mastra adapter routes, the `/web/*` routes, and
 * the static UI handlers so the gate covers every request. Composes the shared
 * `registerAuthRoutes` + `createFactoryAuthGate` factories so the local Hono server
 * and the platform Mastra entry stay behavior-identical.
 */
export function mountFactoryAuth(app: Hono<any>, options: MountFactoryAuthOptions = {}): boolean {
  const provider = options.provider ?? envFallbackAuthProvider(options.redirectUri);
  if (!provider) return false;

  registerAuthRoutes(app, provider, { publicUrl: options.publicUrl });
  app.use('*', createFactoryAuthGate(provider));
  return true;
}
