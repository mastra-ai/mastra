/**
 * Per-tenant credential resolution seam for deployed (multi-user) servers.
 *
 * Locally, model resolution reads the server-global file-backed `AuthStorage`.
 * A deployed web host registers a {@link CredentialStoreProvider} at boot; from
 * then on `resolveModel` uses the host's trusted execution policy, never mutable
 * session state. Factory scope reads organization credentials only. User scope reads
 * the Factory session owner's credentials only, or the authenticated principal
 * for project-less personal sessions.
 *
 * When no provider is registered (TUI, local web), everything falls through to
 * the existing global behavior unchanged.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { RequestContext } from '@mastra/core/request-context';
import type { RequestContextReader } from '../auth/account-routing-context.js';
import type { CredentialStore } from '../auth/types.js';

export type CredentialScope = 'factory' | 'user';

/** The identity and exclusive scope a credential lookup is resolved against. */
export interface CredentialTenant {
  /** Org tenant; absent for personal accounts (store impls may synthesize one). */
  orgId?: string;
  /** Stable user id used for user-scoped credentials and tenant cache keys. */
  userId: string;
  /** Exclusive credential scope for this request. */
  credentialScope: CredentialScope;
}

/**
 * Returns a tenant-scoped {@link CredentialStore}, or `undefined` when tenant
 * storage is unavailable. Must be synchronous — implementations serve from a
 * primed snapshot and do authoritative async work inside `getApiKey`.
 */
export type CredentialStoreProvider = (tenant: CredentialTenant) => CredentialStore | undefined;

export type CredentialTenantResolver = (requestContext: RequestContext) => Promise<CredentialTenant | undefined>;

/** Options for a {@link CredentialTenantResolver} registered with {@link setCredentialStoreProvider}. */
export interface CredentialTenantResolverOptions {
  /**
   * Lets a later preparation of the same request context object reuse the tenant the resolver
   * returned, for up to 15 seconds, instead of calling the resolver again. Return every value the
   * resolver's decision depends on, read from the context it receives (for a derived context, the
   * parent it resolves against). Any difference in the list, including its length, or a change of
   * the authenticated user or the `controller` session, resource or thread, calls the resolver again.
   * An empty list declares nothing beyond those, so reuse then depends on them alone.
   *
   * Each value is compared with `Object.is`: return the values themselves. An object or array built
   * fresh on each call never matches, so the policy is silently never reused. The function must be
   * synchronous (a returned Promise counts as no declaration, and a rejected one is not caught) and
   * must not write the request context. If it throws, the resolver is called.
   *
   * Inputs outside the context (a database row) are not seen, so a change to them takes effect after
   * at most 15 seconds. Without this option the resolver is called on every preparation.
   */
  policyInputs?: (requestContext: RequestContext) => readonly unknown[];
}

const CREDENTIAL_POLICY_KEY = 'mastracode__credentialPolicy';
/** How long a policy resolved on a context is reused by later preparations of that same object. */
const POLICY_REUSE_MS = 15_000;
let credentialStoreProvider: CredentialStoreProvider | undefined;
let credentialTenantResolver: CredentialTenantResolver | undefined;
let credentialPolicyInputs: CredentialTenantResolverOptions['policyInputs'];

/** What a lookup was resolved for, read from its source context when the lookup started. */
interface PolicyIdentity {
  principalUserId: unknown;
  principalOrgId: unknown;
  controller: unknown;
  sessionId: unknown;
  resourceId: unknown;
  threadId: unknown;
}

interface TrustedPolicy {
  tenant?: CredentialTenant;
  sourceContext: RequestContext;
  /**
   * Set once installed: the context object it was installed on, with what it was resolved for and
   * when that lookup started, on the monotonic clock so a wall-clock step cannot extend reuse.
   */
  resolved?: { installedOn: RequestContext; identity: PolicyIdentity; inputs?: readonly unknown[]; startedAt: number };
}

/** The host's declared policy inputs, or undefined when it declared none or reading them failed. */
function readPolicyInputs(sourceContext: RequestContext): readonly unknown[] | undefined {
  if (!credentialPolicyInputs) return undefined;
  try {
    const inputs = credentialPolicyInputs(sourceContext);
    return Array.isArray(inputs) ? [...inputs] : undefined;
  } catch {
    return undefined;
  }
}

function sameInputs(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  return !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

let trustedTenants = new WeakMap<object, TrustedPolicy>();
let preparationOrder = new WeakMap<RequestContext, { started: number; installed: number }>();

function policyIdentity(sourceContext: RequestContext): PolicyIdentity {
  const controller = sourceContext.get('controller') as
    | { sessionId?: unknown; resourceId?: unknown; threadId?: unknown }
    | undefined;
  // The principal fields the tenant resolver reads, so a `user` entry changed in place is seen too.
  const principal = resolveAuthenticatedCredentialTenant(sourceContext);
  return {
    principalUserId: principal?.userId,
    principalOrgId: principal?.orgId,
    controller,
    sessionId: controller?.sessionId,
    resourceId: controller?.resourceId,
    threadId: controller?.threadId,
  };
}

function sameIdentity(a: PolicyIdentity, b: PolicyIdentity): boolean {
  return (Object.keys(a) as Array<keyof PolicyIdentity>).every(key => Object.is(a[key], b[key]));
}

type CredentialLogger = { error(message: string, meta?: Record<string, unknown>): void };
const consoleLogger: CredentialLogger = { error: (message, meta) => console.error(message, meta) };
let logger: CredentialLogger = consoleLogger;

/** Route credential failures to the host's logger (e.g. Mastra's), so they reach deployed log sinks. */
export function setCredentialLogger(next: CredentialLogger | undefined): void {
  logger = next ?? consoleLogger;
}

const unavailableTenantCredentialStore: CredentialStore = {
  allowEnvironmentFallback: false,
  reload() {},
  get() {
    return undefined;
  },
  getStoredApiKey() {
    return undefined;
  },
  async getApiKey() {
    return undefined;
  },
};

/**
 * Register (or clear) the tenant credential store provider. Deployed-web only.
 * @param resolveTenant - Resolves the tenant for a request; called on every preparation unless
 * `options.policyInputs` declares what its decision depends on
 */
export function setCredentialStoreProvider(
  provider: CredentialStoreProvider | undefined,
  resolveTenant?: CredentialTenantResolver,
  options?: CredentialTenantResolverOptions,
): void {
  credentialStoreProvider = provider;
  credentialTenantResolver = provider ? resolveTenant : undefined;
  credentialPolicyInputs = provider && resolveTenant ? options?.policyInputs : undefined;
  trustedTenants = new WeakMap();
  preparationOrder = new WeakMap();
}

/** Refresh authority before a fresh model invocation; cloned contexts inherit only an opaque token. */
export async function prepareCredentialTenant(requestContext?: RequestContext): Promise<void> {
  await preparePolicy(requestContext);
}

/**
 * {@link prepareCredentialTenant}, returning the policy token it left on the context for its caller:
 * the one it reused, the one it installed, or the newer one that superseded it.
 */
async function preparePolicy(requestContext?: RequestContext): Promise<object | undefined> {
  if (!credentialTenantResolver) return undefined;
  if (!requestContext) throw new Error('Tenant model resolution requires a request context.');
  const inheritedToken = requestContext.get(CREDENTIAL_POLICY_KEY);
  const inheritedPolicy =
    inheritedToken && typeof inheritedToken === 'object' ? trustedTenants.get(inheritedToken) : undefined;
  // Subagents and internal memory contexts can strip the controller's thread identity.
  // Keep their billing origin outside those mutable context fields.
  const sourceController = inheritedPolicy?.sourceContext.get('controller') as { resourceId?: string } | undefined;
  const sourceContext =
    inheritedPolicy && sourceController?.resourceId ? inheritedPolicy.sourceContext : requestContext;
  const identity = policyIdentity(sourceContext);
  const inputs = readPolicyInputs(sourceContext);
  const order = preparationOrder.get(requestContext) ?? { started: 0, installed: 0 };
  const startedAt = performance.now();
  // Reuse leaves the context untouched, so Agent can keep resolutions made since. Only for a host
  // that declared its policy inputs, and only on the object the policy was installed on: a clone
  // (each model invocation prepares its own) never reuses, and neither does a context whose
  // identity or declared inputs changed, whose source context changed, or that a newer preparation
  // is still resolving for.
  const resolved = inheritedPolicy?.resolved;
  if (
    inheritedPolicy?.tenant &&
    resolved?.installedOn === requestContext &&
    inheritedPolicy.sourceContext === sourceContext &&
    order.started === order.installed &&
    startedAt - resolved.startedAt < POLICY_REUSE_MS &&
    sameIdentity(resolved.identity, identity) &&
    sameInputs(resolved.inputs, inputs)
  ) {
    // The lookup this skips may also have refreshed the tenant's cached credentials (Factory's does).
    // `reload()` lets a store refresh a stale view in the background. Nothing on this path awaits: a
    // preparation that started while it waited would leave this caller reading its pending token.
    try {
      credentialStoreProvider?.(inheritedPolicy.tenant)?.reload();
    } catch {
      // A store's refresh must not fail a preparation that needs no lookup.
    }
    return inheritedToken as object;
  }
  const token = {};
  requestContext.set(CREDENTIAL_POLICY_KEY, token);
  trustedTenants.set(token, { sourceContext });
  // Overlapping preparations of one context share its policy slot. Each installs its outcome
  // only if no preparation that started after it has installed one already, so a slow or
  // failing older lookup can't replace a newer result, and each caller reads a resolved policy.
  preparationOrder.set(requestContext, order);
  const sequence = ++order.started;
  const install = (tenant?: CredentialTenant) => {
    if (sequence < order.installed) return;
    order.installed = sequence;
    const installed = {};
    trustedTenants.set(installed, {
      tenant,
      sourceContext,
      resolved: { installedOn: requestContext, identity, inputs, startedAt },
    });
    requestContext.set(CREDENTIAL_POLICY_KEY, installed);
  };
  let tenant: CredentialTenant | undefined;
  try {
    tenant = await credentialTenantResolver(sourceContext);
  } catch (error) {
    install();
    throw error;
  }
  install(tenant);
  if (!tenant) throw unresolvedTenantError(sourceContext, Boolean(inheritedPolicy));
  // This preparation's install, or a newer one's if that installed first.
  return requestContext.get(CREDENTIAL_POLICY_KEY) as object;
}

/**
 * Explain a failed tenant resolution. The message is safe to show the end user
 * (channels post it into the chat); the warning carries non-secret diagnostics
 * and the stack, which is what locates a caller that dropped the request context.
 */
function unresolvedTenantError(sourceContext: RequestContext, inherited: boolean): Error {
  const authenticated = resolveAuthenticatedCredentialTenant(sourceContext) !== undefined;
  const error = new Error(
    authenticated
      ? 'Tenant model credential policy could not be resolved: no credential policy applies to this request.'
      : 'Tenant model credential policy could not be resolved: the request has no authenticated user.',
  );
  const controller = sourceContext.get('controller') as { resourceId?: unknown; threadId?: unknown } | undefined;
  logger.error('[MastraCode] Tenant model credential policy could not be resolved', {
    reason: authenticated ? 'no-policy-for-principal' : 'missing-user-context',
    hasUser: sourceContext.get('user') !== undefined,
    inheritedPolicy: inherited,
    hasControllerResource: typeof controller?.resourceId === 'string',
    hasControllerThread: typeof controller?.threadId === 'string',
    // Ids and key names only: the stack loses the caller across async hops, so
    // these identify which session and which kind of start built the context.
    resourceId: typeof controller?.resourceId === 'string' ? controller.resourceId : undefined,
    threadId: typeof controller?.threadId === 'string' ? controller.threadId : undefined,
    contextKeys: Array.from(sourceContext.keys()).map(String),
    stack: error.stack,
  });
  return error;
}

export function withCredentialTenantPreparation<T>(
  resolve: (ctx: { requestContext: RequestContext }) => T | Promise<T>,
) {
  return async (ctx: { requestContext: RequestContext }): Promise<T> => {
    const token = await preparePolicy(ctx.requestContext);
    if (!token) return resolve(ctx);
    // The caller reads the policy its own preparation left, even if a preparation of the same context
    // that started since holds the slot with its pending token. Only while `resolve` runs: work it
    // leaves behind reads the context's current policy.
    const owned: OwnedPolicy = { context: ctx.requestContext, token, active: true };
    try {
      return await ownedPolicy.run(owned, () => resolve(ctx));
    } finally {
      owned.active = false;
    }
  };
}

interface OwnedPolicy {
  context: RequestContext;
  token: object;
  active: boolean;
}
const ownedPolicy = new AsyncLocalStorage<OwnedPolicy>();

/**
 * Whether a tenant provider is registered. Used to disable the
 * `loadStoredApiKeysIntoEnv` side-channel in deployed mode — per-tenant
 * credentials must never leak into process-global env vars.
 */
export function hasCredentialStoreProvider(): boolean {
  return credentialStoreProvider !== undefined;
}

export function hasCredentialTenantResolver(): boolean {
  return credentialTenantResolver !== undefined;
}

/** Shape the web auth gate stashes on the request context under `user`. */
interface RequestContextUser {
  workosId?: string;
  id?: string;
  organizationId?: string;
}

/**
 * Session-shaped `authenticateToken` results (better-auth) arrive as a wrapper
 * whose active org lives on the session half rather than on the user.
 */
interface RequestContextSession {
  user?: RequestContextUser;
  session?: { activeOrganizationId?: string };
}

export function resolveCredentialScope(requestContext?: RequestContext): CredentialScope {
  return resolveTenantFromRequestContext(requestContext)?.credentialScope ?? 'user';
}

/**
 * Derive the calling tenant from a request context, if an authenticated web
 * user was stashed on it. Mirrors the web layer's stable-id resolution
 * (`workosId` falling back to the provider `id`).
 *
 * Session state and HTTP-supplied policy values never establish credential authority.
 */
export function resolveTenantFromRequestContext(requestContext?: RequestContextReader): CredentialTenant | undefined {
  if (!credentialTenantResolver) return resolveAuthenticatedCredentialTenant(requestContext);
  const owned = ownedPolicy.getStore();
  const token =
    owned?.active && requestContext && owned.context === requestContext
      ? owned.token
      : requestContext?.get(CREDENTIAL_POLICY_KEY);
  return token && typeof token === 'object' ? trustedTenants.get(token)?.tenant : undefined;
}

/** Authenticated principal only, for hosts resolving durable session ownership. */
export function resolveAuthenticatedCredentialTenant(
  requestContext?: RequestContextReader,
): CredentialTenant | undefined {
  const raw = requestContext?.get('user') as (RequestContextUser & RequestContextSession) | undefined;
  if (!raw || typeof raw !== 'object') return undefined;

  // Precedence matches `toFactoryAuthUser` in `@mastra/factory`: a wrapper's org
  // comes from the session half only, never from the inner user.
  const wrapped = Boolean(raw.user && typeof raw.user === 'object' && raw.session && typeof raw.session === 'object');
  const user = wrapped ? (raw.user as RequestContextUser) : raw;
  const principalOrgId = wrapped ? raw.session?.activeOrganizationId : user.organizationId;
  const principalUserId = user.workosId ?? user.id;
  if (typeof principalUserId !== 'string' || !principalUserId) return undefined;
  if (principalOrgId !== undefined && typeof principalOrgId !== 'string') return undefined;

  return { orgId: principalOrgId, userId: principalUserId, credentialScope: 'user' };
}

/**
 * Resolve the credential store for a request. Local mode returns `undefined`
 * and keeps the global `AuthStorage` behavior. Once deployed web registers a
 * provider, missing tenant identity or unavailable tenant storage fails closed
 * through an empty store that also disables process-environment fallback.
 */
export function resolveCredentialStore(requestContext?: RequestContextReader): CredentialStore | undefined {
  if (!credentialStoreProvider) return undefined;
  const tenant = resolveTenantFromRequestContext(requestContext);
  if (!tenant) {
    const rawUser = requestContext?.get('user');
    logger.error('[MastraCode] Tenant credential resolution failed closed', {
      reason: rawUser === undefined ? 'missing-user-context' : 'credential-policy-unavailable',
      hasRequestContext: requestContext !== undefined,
    });
    return unavailableTenantCredentialStore;
  }
  const store = credentialStoreProvider(tenant);
  if (!store) {
    logger.error('[MastraCode] Tenant credential resolution failed closed', {
      reason: 'credential-store-unavailable',
      hasOrganization: tenant.orgId !== undefined,
      credentialScope: tenant.credentialScope,
      ownerResolved: tenant.credentialScope === 'factory' || tenant.userId !== undefined,
    });
    return unavailableTenantCredentialStore;
  }
  return store;
}
