/**
 * Web OAuth sign-in routes for model providers (Settings › Providers).
 *
 * Wraps the SDK's step-based OAuth primitives (start/complete for Anthropic's
 * paste-code PKCE flow, start/poll for the Codex/Copilot/xAI device flows) in
 * HTTP routes. Flow state lives in login sessions — the `model-credentials`
 * domain's `oauth_login_sessions` table in tenant mode (any replica can
 * complete/poll), an in-memory store in local mode — so a flow can span
 * requests. Completed credentials are **user-scoped by default**; org admins
 * can start a flow with `{ scope: 'org' }` to share the credential with the
 * whole org. Local mode writes to the file-backed `AuthStorage`.
 *
 * A provider can hold several subscriptions (two Claude Max plans, say):
 * `{ addAccount: true }` signs in one more, `{ accountId }` signs in again to
 * that one, and a start without either behaves as it did before.
 *
 * Tokens never leave the server; responses only carry flow metadata (URLs,
 * user codes, poll delays).
 */

import { MAX_OAUTH_ACCOUNTS_PER_PROVIDER } from '@internal/factory-contract';
import { nextPollDelayMs } from '@mastra/code-sdk/auth/device-code';
import { completeAnthropicLogin, startAnthropicLogin } from '@mastra/code-sdk/auth/providers/anthropic';
import {
  copilotNextPollDelayMs,
  pollGitHubCopilotDeviceLogin,
  startGitHubCopilotDeviceLogin,
} from '@mastra/code-sdk/auth/providers/github-copilot';
import type { CopilotDeviceLoginPending } from '@mastra/code-sdk/auth/providers/github-copilot';
import { pollCodexDeviceLogin, startCodexDeviceLogin } from '@mastra/code-sdk/auth/providers/openai-codex';
import type { CodexDeviceLoginPending } from '@mastra/code-sdk/auth/providers/openai-codex';
import { pollXAIDeviceLogin, startXAIDeviceLogin } from '@mastra/code-sdk/auth/providers/xai';
import type { XAIDeviceLoginPending } from '@mastra/code-sdk/auth/providers/xai';
import { getOAuthProvider } from '@mastra/code-sdk/auth/storage';
import type { AuthStorage } from '@mastra/code-sdk/auth/storage';
import type { OAuthCredentials } from '@mastra/code-sdk/auth/types';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';

import { providerDisplayName } from '../provider-display-name.js';
import { ModelCredentialsStorage, OAuthAccountLimitError } from '../storage/domains/credentials/base.js';
import type {
  AddAccountOptions,
  AlreadyHeldAccount,
  LoginAccountTarget,
  LoginCredentialScope,
  LoginSessionKind,
  LoginSessionRow,
} from '../storage/domains/credentials/base.js';
import { getAuthProviderId, resolveCredentialContext } from './provider-credentials.js';
import type { CredentialContext } from './provider-credentials.js';
import { loose, Route } from './route.js';
import type { RouteAuth, RouteDependencies } from './route.js';

/** Lifetime of a paste-code session (Anthropic gives no explicit expiry). */
const PASTE_CODE_TTL_MS = 10 * 60 * 1000;

interface OAuthFlowStart {
  url: string;
  userCode?: string;
  instructions: string;
  /** ms epoch after which the flow expires. */
  expiresAt: number;
  /** Delay before the first upstream poll (device-code flows only). */
  nextPollMs?: number;
  /** Serializable flow state persisted in the login session. */
  pending: Record<string, unknown>;
}

type OAuthFlowPoll =
  | { status: 'complete'; credentials: OAuthCredentials }
  | { status: 'pending'; nextPollMs: number; pending?: Record<string, unknown> }
  | { status: 'failed'; error: string };

interface OAuthFlow {
  kind: LoginSessionKind;
  start(): Promise<OAuthFlowStart>;
  /** Paste-code flows: exchange the pasted code for credentials. Throws on bad input. */
  complete?(pending: Record<string, unknown>, code: string): Promise<OAuthCredentials>;
  /** Device-code flows: perform exactly one upstream poll. */
  poll?(pending: Record<string, unknown>): Promise<OAuthFlowPoll>;
}

/** Web OAuth flows keyed by *catalog* provider id (mirrors {@link WEB_OAUTH_PROVIDERS}). */
const OAUTH_FLOWS: Record<string, OAuthFlow> = {
  anthropic: {
    kind: 'paste-code',
    start: async () => {
      const { url, verifier } = await startAnthropicLogin();
      return {
        url,
        instructions: 'Open the link, authorize, then paste the code shown on the final page.',
        expiresAt: Date.now() + PASTE_CODE_TTL_MS,
        pending: { verifier },
      };
    },
    complete: (pending, code) => completeAnthropicLogin(code, String(pending.verifier ?? '')),
  },
  openai: {
    kind: 'device-code',
    start: async () => {
      const p = await startCodexDeviceLogin();
      return {
        url: p.url,
        userCode: p.userCode,
        instructions: p.instructions,
        expiresAt: p.deadlineAt,
        nextPollMs: p.intervalMs,
        pending: { ...p },
      };
    },
    poll: async pending => {
      const r = await pollCodexDeviceLogin(pending as unknown as CodexDeviceLoginPending);
      if (r.status === 'complete') return { status: 'complete', credentials: r.credentials };
      if (r.status === 'pending') return { status: 'pending', nextPollMs: r.nextPollMs };
      return { status: 'failed', error: r.error };
    },
  },
  'github-copilot': {
    kind: 'device-code',
    start: async () => {
      const p = await startGitHubCopilotDeviceLogin();
      return {
        url: p.url,
        userCode: p.userCode,
        instructions: p.instructions,
        expiresAt: p.deadlineAt,
        nextPollMs: copilotNextPollDelayMs(p),
        pending: { ...p },
      };
    },
    poll: async pending => {
      const p = pending as unknown as CopilotDeviceLoginPending;
      // Web flows are always started against github.com (no Enterprise input).
      // Never let deserialized session state redirect server-side polling to
      // an arbitrary hostname.
      if (p.domain !== 'github.com' || p.enterpriseDomain !== undefined) {
        return { status: 'failed', error: 'Unsupported GitHub host' };
      }
      const r = await pollGitHubCopilotDeviceLogin(p);
      if (r.status === 'complete') return { status: 'complete', credentials: r.credentials };
      if (r.status === 'pending') return { status: 'pending', nextPollMs: r.nextPollMs, pending: { ...r.pending } };
      return { status: 'failed', error: r.error };
    },
  },
  xai: {
    kind: 'device-code',
    start: async () => {
      const p = await startXAIDeviceLogin();
      return {
        url: p.url,
        userCode: p.userCode,
        instructions: p.instructions,
        expiresAt: p.state.deadlineAt,
        nextPollMs: nextPollDelayMs(p.state),
        pending: { ...p },
      };
    },
    poll: async pending => {
      const r = await pollXAIDeviceLogin(pending as unknown as XAIDeviceLoginPending);
      if (r.status === 'complete') return { status: 'complete', credentials: r.credentials };
      if (r.status === 'pending') return { status: 'pending', nextPollMs: r.nextPollMs, pending: { ...r.pending } };
      return { status: 'failed', error: r.error };
    },
  },
};

/**
 * Local-mode login sessions. Flows in local mode are single-process, so a
 * process-local libsql `:memory:` database (which already handles TTL
 * cleanup) is sufficient.
 */
let localSessionsPromise: Promise<ModelCredentialsStorage> | undefined;
function localSessions(): Promise<ModelCredentialsStorage> {
  localSessionsPromise ??= (async () => {
    const { LibSQLFactoryStorage } = await import('@mastra/libsql');
    const storage = new LibSQLFactoryStorage({ id: 'local-oauth-sessions', url: ':memory:' });
    const store = storage.registerDomain(new ModelCredentialsStorage());
    await storage.init();
    return store;
  })();
  return localSessionsPromise;
}
const LOCAL_TENANT = { orgId: 'local', userId: 'local' } as const;

async function sessionStore(ctx: CredentialContext): Promise<ModelCredentialsStorage> {
  return ctx.mode === 'tenant' ? ctx.storage : localSessions();
}

function sessionTenant(ctx: CredentialContext): { orgId: string; userId: string } {
  return ctx.mode === 'tenant' ? { orgId: ctx.orgId, userId: ctx.userId } : LOCAL_TENANT;
}

/** Load a session and verify it belongs to the caller + provider (else undefined). */
async function loadOwnedSession({
  ctx,
  provider,
  sessionId,
}: {
  ctx: CredentialContext;
  provider: string;
  sessionId: string;
}): Promise<LoginSessionRow | undefined> {
  const session = await (await sessionStore(ctx)).getLoginSession(sessionId);
  if (!session) return undefined;
  const tenant = sessionTenant(ctx);
  if (session.orgId !== tenant.orgId || session.userId !== tenant.userId) return undefined;
  if (session.provider !== provider) return undefined;
  return session;
}

function readAccountTarget(body: Record<string, unknown>): LoginAccountTarget | undefined {
  if (body.addAccount === true) return { add: true };
  if (typeof body.accountId === 'string') return { accountId: body.accountId };
  return undefined;
}

/** Who the subscription belongs to, when the provider can tell. Only a label, so a lookup failure never fails the sign-in. */
async function accountLabel(authProviderId: string, credentials: OAuthCredentials): Promise<string | undefined> {
  return getOAuthProvider(authProviderId)
    ?.getAccountLabel?.(credentials)
    .catch(() => undefined);
}

/** The sign-in dialogs show this message as it is. */
function accountLimitReached(provider: string) {
  return {
    error: 'account_limit_reached',
    message: `${providerDisplayName(provider)} already holds ${MAX_OAUTH_ACCOUNTS_PER_PROVIDER} accounts. Remove one to add another.`,
  };
}

/**
 * Persist completed OAuth credentials — user-scoped unless the flow was
 * started org-wide — onto the subscription the flow was started for.
 * Stores nothing and says so when it would be one subscription too many.
 */
async function persistOAuthCredential({
  ctx,
  provider,
  session,
  credentials,
  authStorage,
  onCredentialsChanged,
}: {
  ctx: CredentialContext;
  provider: string;
  session: Pick<LoginSessionRow, 'credentialScope' | 'accountTarget'>;
  credentials: OAuthCredentials;
  authStorage: AuthStorage | undefined;
  onCredentialsChanged: (tenant: { orgId: string; userId?: string }) => void;
}): Promise<{ alreadySignedIn?: { label?: string } } | 'account_limit_reached'> {
  const authProviderId = getAuthProviderId(provider);
  const target = session.accountTarget;
  if (ctx.mode === 'tenant') {
    const scope = session.credentialScope ?? 'user';
    const tenant = { orgId: ctx.orgId, ...(scope === 'org' ? {} : { userId: ctx.userId }) };
    // A start that names no subscription comes from a client that knows one per provider.
    const replace: AddAccountOptions['replace'] = !target ? 'first' : 'accountId' in target ? target : undefined;
    const label = await accountLabel(authProviderId, credentials);
    let held: AlreadyHeldAccount | undefined;
    try {
      held = await ctx.storage.addAccount(
        tenant,
        authProviderId,
        { type: 'oauth', ...credentials },
        { ...(label ? { label } : {}), ...(replace ? { replace } : {}) },
      );
    } catch (error) {
      if (error instanceof OAuthAccountLimitError) return 'account_limit_reached';
      throw error;
    }
    onCredentialsChanged(tenant);
    return held ? { alreadySignedIn: held.label ? { label: held.label } : {} } : {};
  }
  if (!authStorage) throw new Error('Credential storage is not available');
  if (!target) {
    await authStorage.addAccount(authProviderId, credentials);
    return {};
  }
  authStorage.reload();
  const heldIds = new Set(authStorage.listAccounts(authProviderId).map(account => account.id));
  const replaceAccountId = 'accountId' in target ? target.accountId : undefined;
  // As in tenant mode, a subscription already held under another account renews that one, and one
  // whose aimed account was removed while the flow ran becomes a new one. The store decides both
  // from the read it writes, so another instance's write can't make this overwrite the aimed account.
  const stored = await authStorage.addAccount(authProviderId, credentials, {
    activate: false,
    ...(replaceAccountId ? { replaceAccountId, renewHeld: true } : {}),
  });
  if (stored.id === replaceAccountId) return {};
  // Leaving the aimed account in place means the store renewed the one holding this subscription,
  // even if another instance added that one after this route listed the accounts.
  const aimedKept = authStorage.listAccounts(authProviderId).some(account => account.id === replaceAccountId);
  if (!aimedKept && !heldIds.has(stored.id)) return {};
  return { alreadySignedIn: stored.label ? { label: stored.label } : {} };
}

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = (await c.req.json()) as unknown;
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const ACCOUNT_LABEL_MAX = 80;

/** The tenant a request about one subscription targets: `?scope=org` reaches a shared org subscription (admin-only). */
async function accountTenant(
  c: Context,
  auth: RouteAuth,
  ctx: { orgId: string; userId: string },
  action: 'remove' | 'rename',
): Promise<{ orgId: string; userId?: string } | { response: Response }> {
  if (c.req.query('scope') !== 'org') return { orgId: ctx.orgId, userId: ctx.userId };
  if (!(await auth.isOrganizationAdmin(loose(c), ctx.orgId))) {
    return {
      response: c.json({ error: 'forbidden', message: `Only org admins can ${action} an org-wide sign-in` }, 403),
    };
  }
  return { orgId: ctx.orgId };
}

export interface OAuthRoutesDeps extends RouteDependencies {
  /** File-backed credential store; used in local (no-auth) mode. */
  authStorage?: AuthStorage;
  /** Tenant credential domain handle; absent in local (no-DB) mode. */
  modelCredentials?: ModelCredentialsStorage;
  /** Notifies the host after tenant credentials change so caches can be dropped. */
  onCredentialsChanged?: (tenant: { orgId: string; userId?: string }) => void;
}

/**
 * Provider OAuth sign-in routes as Mastra `apiRoutes`:
 *   - `POST   /web/config/providers/:provider/oauth/start`              — begin a sign-in flow
 *   - `POST   /web/config/providers/:provider/oauth/complete`           — paste-code exchange
 *   - `POST   /web/config/providers/:provider/oauth/poll`               — one device-code poll
 *   - `DELETE /web/config/providers/:provider/oauth/session/:sessionId` — cancel a flow
 *   - `DELETE /web/config/providers/:provider/oauth`                    — sign out (caller only)
 *   - `DELETE /web/config/providers/:provider/oauth/accounts/:accountId` — remove one subscription
 *   - `PATCH  /web/config/providers/:provider/oauth/accounts/:accountId` — name one subscription
 */
export class OAuthRoutes extends Route<OAuthRoutesDeps> {
  routes(): ApiRoute[] {
    const { auth, authStorage, modelCredentials } = this.deps;
    const onCredentialsChanged = this.deps.onCredentialsChanged ?? (() => {});

    return [
      registerApiRoute('/web/config/providers/:provider/oauth/start', {
        method: 'POST',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const provider = c.req.param('provider');
          const flow = OAUTH_FLOWS[provider];
          if (!flow) {
            return c.json({ error: 'oauth_not_supported', message: `Provider does not support web sign-in` }, 404);
          }
          // Body may carry `{ mode }` for future multi-mode providers; each web
          // flow currently has exactly one mode, so an unknown mode is rejected.
          const body = await readJsonBody(loose(c));
          if (typeof body.mode === 'string' && body.mode !== flow.kind) {
            return c.json({ error: 'invalid_mode', message: `Unsupported mode for ${provider}: ${body.mode}` }, 400);
          }

          // Optional `{ scope: 'org' }` shares the completed credential with
          // the whole org (admin-only, tenant mode). Anything else is personal.
          const scope: LoginCredentialScope = body.scope === 'org' ? 'org' : 'user';
          if (scope === 'org' && ctx.mode === 'tenant' && !(await auth.isOrganizationAdmin(loose(c), ctx.orgId))) {
            return c.json({ error: 'forbidden', message: 'Only org admins can sign in for the whole org' }, 403);
          }

          // An `accountId` that names nothing would otherwise read as a plain sign-in and replace the first subscription.
          if ('accountId' in body && (typeof body.accountId !== 'string' || !body.accountId)) {
            return c.json({ error: 'invalid_account_id', message: 'accountId must be a non-empty string' }, 400);
          }
          if (body.addAccount === true && 'accountId' in body) {
            return c.json({ error: 'invalid_account_target', message: 'Send addAccount or accountId, not both' }, 400);
          }

          let started: OAuthFlowStart;
          try {
            started = await flow.start();
          } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
          }

          const accountTarget = readAccountTarget(body);
          const sessionId = globalThis.crypto.randomUUID();
          const tenant = sessionTenant(ctx);
          await (
            await sessionStore(ctx)
          ).createLoginSession({
            sessionId,
            orgId: tenant.orgId,
            userId: tenant.userId,
            provider,
            kind: flow.kind,
            ...(scope === 'org' && ctx.mode === 'tenant' ? { credentialScope: scope } : {}),
            ...(accountTarget ? { accountTarget } : {}),
            pending: started.pending,
            expiresAt: new Date(started.expiresAt),
            nextPollAt: started.nextPollMs != null ? new Date(Date.now() + started.nextPollMs) : null,
          });

          return c.json({
            sessionId,
            kind: flow.kind,
            url: started.url,
            ...(started.userCode ? { userCode: started.userCode } : {}),
            instructions: started.instructions,
            expiresAt: started.expiresAt,
            ...(started.nextPollMs != null ? { nextPollMs: started.nextPollMs } : {}),
          });
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth/complete', {
        method: 'POST',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const provider = c.req.param('provider');
          const flow = OAUTH_FLOWS[provider];
          if (!flow?.complete) return c.json({ error: 'oauth_not_supported' }, 404);

          const body = await readJsonBody(loose(c));
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          const code = typeof body.code === 'string' ? body.code.trim() : '';
          if (!sessionId || !code) return c.json({ error: 'Missing required fields: sessionId, code' }, 400);

          const session = await loadOwnedSession({ ctx, provider, sessionId });
          if (!session) return c.json({ error: 'session_not_found' }, 404);
          if (session.kind !== 'paste-code') return c.json({ error: 'wrong_session_kind' }, 400);
          // Org-scoped flows recheck admin access at completion time — the
          // caller may have lost admin since the flow was started.
          if (
            session.credentialScope === 'org' &&
            ctx.mode === 'tenant' &&
            !(await auth.isOrganizationAdmin(loose(c), ctx.orgId))
          ) {
            return c.json({ error: 'forbidden', message: 'Only org admins can sign in for the whole org' }, 403);
          }

          const claimed = await (
            await sessionStore(ctx)
          ).claimLoginSession(sessionId, {
            orgId: session.orgId,
            userId: session.userId,
            provider,
            kind: 'paste-code',
          });
          if (!claimed) return c.json({ error: 'oauth_in_progress' }, 409);

          let credentials: OAuthCredentials;
          try {
            credentials = await flow.complete(claimed.pending, code);
          } catch (error) {
            await (await sessionStore(ctx)).touchLoginSession(sessionId, { nextPollAt: null });
            return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
          }

          const outcome = await persistOAuthCredential({
            ctx,
            provider,
            session: claimed,
            credentials,
            authStorage,
            onCredentialsChanged,
          });
          await (await sessionStore(ctx)).deleteLoginSession(sessionId);
          if (outcome === 'account_limit_reached') return c.json(accountLimitReached(provider), 409);
          return c.json({ status: 'complete', ok: true, ...outcome });
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth/poll', {
        method: 'POST',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const provider = c.req.param('provider');
          const flow = OAUTH_FLOWS[provider];
          if (!flow?.poll) return c.json({ error: 'oauth_not_supported' }, 404);

          const body = await readJsonBody(loose(c));
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (!sessionId) return c.json({ error: 'Missing required field: sessionId' }, 400);

          const session = await loadOwnedSession({ ctx, provider, sessionId });
          if (!session) return c.json({ error: 'session_not_found' }, 404);
          if (session.kind !== 'device-code') return c.json({ error: 'wrong_session_kind' }, 400);
          // Org-scoped flows recheck admin access before the credential write —
          // the caller may have lost admin since the flow was started.
          if (
            session.credentialScope === 'org' &&
            ctx.mode === 'tenant' &&
            !(await auth.isOrganizationAdmin(loose(c), ctx.orgId))
          ) {
            return c.json({ error: 'forbidden', message: 'Only org admins can sign in for the whole org' }, 403);
          }

          // Server-side rate limit: at most one upstream poll per interval,
          // regardless of how eagerly the client calls this route.
          const now = Date.now();
          const nextPollAt = session.nextPollAt?.getTime();
          // claimLoginSession parks next_poll_at at expires_at while another
          // request owns the flow. That is a lock, not a schedule, so fall
          // through to the claim and take its short retry instead.
          const parkedByClaim = nextPollAt != null && nextPollAt >= session.expiresAt.getTime();
          if (nextPollAt != null && now < nextPollAt && !parkedByClaim) {
            return c.json({ status: 'pending', nextPollMs: nextPollAt - now });
          }

          const claimed = await (
            await sessionStore(ctx)
          ).claimLoginSession(sessionId, {
            orgId: session.orgId,
            userId: session.userId,
            provider,
            kind: 'device-code',
          });
          if (!claimed) return c.json({ status: 'pending', nextPollMs: 250 });

          let result: OAuthFlowPoll;
          try {
            result = await flow.poll(claimed.pending);
          } catch (error) {
            await (await sessionStore(ctx)).touchLoginSession(sessionId, { nextPollAt: null });
            throw error;
          }

          if (result.status === 'complete') {
            const outcome = await persistOAuthCredential({
              ctx,
              provider,
              session: claimed,
              credentials: result.credentials,
              authStorage,
              onCredentialsChanged,
            });
            await (await sessionStore(ctx)).deleteLoginSession(sessionId);
            if (outcome === 'account_limit_reached') return c.json(accountLimitReached(provider), 409);
            return c.json({ status: 'complete', ok: true, ...outcome });
          }

          if (result.status === 'failed') {
            await (await sessionStore(ctx)).deleteLoginSession(sessionId);
            return c.json({ status: 'failed', error: result.error });
          }

          await (
            await sessionStore(ctx)
          ).touchLoginSession(sessionId, {
            ...(result.pending ? { pending: result.pending } : {}),
            nextPollAt: new Date(now + result.nextPollMs),
          });
          return c.json({ status: 'pending', nextPollMs: result.nextPollMs });
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth/session/:sessionId', {
        method: 'DELETE',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const provider = c.req.param('provider');
          const sessionId = c.req.param('sessionId');
          const session = await loadOwnedSession({ ctx, provider, sessionId });
          if (session) await (await sessionStore(ctx)).deleteLoginSession(sessionId);
          return c.json({ ok: true });
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth', {
        method: 'DELETE',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const provider = c.req.param('provider');
          const authProviderId = getAuthProviderId(provider);
          // `?scope=org` removes the shared org credential (admin-only);
          // default removes the caller's personal credential only.
          const scope = c.req.query('scope') === 'org' ? 'org' : 'user';
          try {
            if (ctx.mode === 'tenant') {
              if (scope === 'org' && !(await auth.isOrganizationAdmin(loose(c), ctx.orgId))) {
                return c.json({ error: 'forbidden', message: 'Only org admins can remove an org-wide sign-in' }, 403);
              }
              const tenant = { orgId: ctx.orgId, ...(scope === 'org' ? {} : { userId: ctx.userId }) };
              await ctx.storage.removeCredential(tenant, authProviderId);
              onCredentialsChanged(tenant);
            } else {
              if (!authStorage) return c.json({ error: 'Credential storage is not available' }, 503);
              authStorage.logout(authProviderId);
            }
            return c.json({ ok: true });
          } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
          }
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth/accounts/:accountId', {
        method: 'DELETE',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const authProviderId = getAuthProviderId(c.req.param('provider'));
          const accountId = c.req.param('accountId');
          if (ctx.mode === 'tenant') {
            const tenant = await accountTenant(loose(c), auth, ctx, 'remove');
            if ('response' in tenant) return tenant.response;
            if (!(await ctx.storage.removeAccount(tenant, authProviderId, accountId))) {
              return c.json({ error: 'account_not_found' }, 404);
            }
            onCredentialsChanged(tenant);
            return c.json({ ok: true });
          }
          if (!authStorage) return c.json({ error: 'Credential storage is not available' }, 503);
          // Read the file the mutation will read, so the answer matches what it finds.
          authStorage.reload();
          if (!authStorage.listAccounts(authProviderId).some(account => account.id === accountId)) {
            return c.json({ error: 'account_not_found' }, 404);
          }
          authStorage.removeAccount(authProviderId, accountId);
          return c.json({ ok: true });
        },
      }),

      registerApiRoute('/web/config/providers/:provider/oauth/accounts/:accountId', {
        method: 'PATCH',
        requiresAuth: false,
        handler: async c => {
          const ctx = await resolveCredentialContext({ c: loose(c), auth, credentials: modelCredentials });
          if ('response' in ctx) return ctx.response;

          const body = await readJsonBody(c);
          // Same shape as a session title, whose rename dialog this shares: runs of whitespace
          // collapse, and the cap counts code points, so an emoji is one character.
          const label = typeof body.label === 'string' ? body.label.replace(/\s+/g, ' ').trim() : '';
          if (!label || [...label].length > ACCOUNT_LABEL_MAX) {
            return c.json(
              { error: 'invalid_label', message: `label must be 1 to ${ACCOUNT_LABEL_MAX} characters` },
              400,
            );
          }
          const authProviderId = getAuthProviderId(c.req.param('provider'));
          const accountId = c.req.param('accountId');
          if (ctx.mode === 'tenant') {
            const tenant = await accountTenant(loose(c), auth, ctx, 'rename');
            if ('response' in tenant) return tenant.response;
            if (!(await ctx.storage.renameAccount(tenant, authProviderId, accountId, label))) {
              return c.json({ error: 'account_not_found' }, 404);
            }
            onCredentialsChanged(tenant);
            return c.json({ ok: true });
          }
          if (!authStorage) return c.json({ error: 'Credential storage is not available' }, 503);
          // Read the file the mutation will read, so the answer matches what it finds.
          authStorage.reload();
          if (!authStorage.listAccounts(authProviderId).some(account => account.id === accountId)) {
            return c.json({ error: 'account_not_found' }, 404);
          }
          authStorage.renameAccount(authProviderId, accountId, label);
          return c.json({ ok: true });
        },
      }),
    ];
  }
}
