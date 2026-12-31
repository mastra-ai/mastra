import { registerApiRoute } from '@mastra/core/server';
import type { ApiRoute } from '@mastra/core/server';
import { loose } from '../../routes/route.js';
import type { RouteAuth } from '../../routes/route.js';
import type { StateSigner } from '../../state-signing.js';
import type { ChannelAccountLinkKey, ChannelIdentityStorage } from '../../storage/domains/channel-identity/base.js';
import type { FactoryProjectsStorage } from '../../storage/domains/projects/base.js';
import { replayQuery } from './gate.js';
import type { ReplayRef } from './gate.js';

/**
 * Payload shape for the Connections list: the platform sender key +
 * link time, without the tenant ids (the caller IS the tenant).
 */
interface ConnectedChannelAccountPayload {
  platform: string;
  externalTeamId: string;
  externalUserId: string;
  /** Display names captured at link time; ids fall back. */
  externalTeamName?: string;
  externalUserName?: string;
  /** Which Factory project this link's channel runs route to (unset = not picked yet). */
  defaultFactoryProjectId?: string;
  linkedAt: string;
}

/** How a platform signs a visitor in, which proves they control the account they link. */
export interface ChannelSignIn {
  /** Public origin of the redirect URL registered with the platform. */
  redirectBaseUrl: string;
  /** Browser-facing origin post-connect redirects land on (the SPA host). */
  uiOrigin?: string;
  /**
   * Finish only for the signed-in person who started. For a platform that redirects to the web
   * app's own origin, where the session cookie is sent.
   */
  requireSession?: boolean;
  authorizeUrl(params: { state: string; redirectUri: string }): string;
  /** The account the platform confirmed. Null, or a throw, links nothing. */
  exchangeCode(params: { code: string; redirectUri: string }): Promise<{
    externalTeamId: string;
    externalUserId: string;
    externalTeamName?: string;
    externalUserName?: string;
  } | null>;
}

/** Matches the signer's own `state` lifetime — past it, `verify` rejects anyway. */
const STATE_REPLAY_WINDOW_MS = 10 * 60 * 1000;

const MAX_REPLAY_REF_LENGTH = 200;

function readReplayRef(threadId: string | undefined, messageId: string | undefined): ReplayRef | null {
  if (!threadId || !messageId) return null;
  if (threadId.length > MAX_REPLAY_REF_LENGTH || messageId.length > MAX_REPLAY_REF_LENGTH) return null;
  return { threadId, messageId };
}

function parseReplayState(value: string | undefined): ReplayRef | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ReplayRef>;
    return typeof parsed.threadId === 'string' && typeof parsed.messageId === 'string'
      ? readReplayRef(parsed.threadId, parsed.messageId)
      : null;
  } catch {
    return null;
  }
}

/**
 * Account-linking routes of one chat platform.
 *
 * A link is only ever written by the sign-in flow below, where the platform
 * itself says which account the visitor controls. `/connect/{platformId}` is
 * just the chat-side entry point: it carries no identity and writes nothing. It
 * sends the visitor to Connections, or, when a Connect card names the message it
 * turned away, straight into the flow so that message runs once they connect.
 */
export function createAccountLinkingRoutes(deps: {
  platformId: string;
  auth: RouteAuth;
  accountLinks: ChannelIdentityStorage;
  /** Signs the `state`, binding the round-trip to the initiating tenant. */
  tenantStateSigner?: StateSigner;
  /**
   * Absent → the sign-in routes respond with an error redirect and the list
   * endpoint reports `canConnect: false` so the UI hides its Connect button.
   */
  signIn?: ChannelSignIn;
  /**
   * Factory projects domain, for validating the per-link default factory and
   * for defaulting a new link to the org's only factory. Unset → the
   * default-factory PATCH route rejects and connect sets no default.
   */
  projects?: FactoryProjectsStorage;
  /**
   * Called once an account is linked from a Connect card, after its
   * default factory is set, to run the message that card turned away. Not
   * awaited: the redirect back to the web app doesn't wait for the run.
   */
  onAccountLinked?: (key: ChannelAccountLinkKey, replay: ReplayRef) => Promise<void>;
}): ApiRoute[] {
  const { platformId, auth, accountLinks, tenantStateSigner, signIn, projects, onAccountLinked } = deps;
  const canConnect = Boolean(signIn && tenantStateSigner);
  const uiOrigin = signIn?.uiOrigin?.replace(/\/$/, '') ?? '';
  const errorUrl = `${uiOrigin}/?${platformId}=error`;
  const signInPath = `/connect/${platformId}/oidc/start`;
  const callbackPath = `/connect/${platformId}/oidc/callback`;
  const redirectUri = `${signIn?.redirectBaseUrl.replace(/\/$/, '') ?? ''}${callbackPath}`;

  // A signed `state` stays valid for its whole 10-minute window, so on its own
  // it authorizes the binding repeatedly: anyone who captures a callback URL
  // can re-run the exchange with their own fresh `code` and bind their
  // account to the tenant that started the flow. Burning the nonce makes
  // the state single-use. Scope note: this is per-process, so it does not stop
  // a replay routed to a different replica — narrowing that further needs
  // shared storage, which is out of proportion to a 10-minute window here.
  const consumedNonces = new Map<string, number>();
  const consumeNonce = (nonce: string): boolean => {
    const now = Date.now();
    for (const [seen, expiresAt] of consumedNonces) {
      if (expiresAt <= now) consumedNonces.delete(seen);
    }
    if (consumedNonces.has(nonce)) return false;
    consumedNonces.set(nonce, now + STATE_REPLAY_WINDOW_MS);
    return true;
  };

  return [
    registerApiRoute(`/connect/${platformId}`, {
      method: 'GET',
      // No auth: nothing here reads a tenant or writes a link. The SPA route
      // this lands on requires a session and bounces through login itself.
      requiresAuth: false,
      handler: async c => {
        // A Connect card names the message it turned away; send the visitor
        // straight into the sign-in flow so that message can run once they are
        // connected. Anything else lands on Connections.
        const replay = readReplayRef(c.req.query('thread'), c.req.query('message'));
        if (canConnect && replay) return c.redirect(`${signInPath}?${replayQuery(replay)}`);
        return c.redirect(`${uiOrigin}/settings/connections`);
      },
    }),
    registerApiRoute(signInPath, {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        if (!signIn || !tenantStateSigner) return c.redirect(errorUrl);

        const factoryProjectId = c.req.query('factoryId')?.trim() || undefined;
        const replay = readReplayRef(c.req.query('thread'), c.req.query('message'));
        const startQuery = [
          factoryProjectId ? `factoryId=${encodeURIComponent(factoryProjectId)}` : '',
          replay ? replayQuery(replay) : '',
        ]
          .filter(Boolean)
          .join('&');
        const startPath = `${signInPath}${startQuery ? `?${startQuery}` : ''}`;

        await auth.ensureUser(loose(c));
        const tenant = auth.tenant(loose(c));
        if (!tenant) {
          return c.redirect(`/auth/login?returnTo=${encodeURIComponent(startPath)}`);
        }

        // Personal accounts have no org; the signer requires a string, so an
        // empty org round-trips and is mapped back to undefined on save.
        const state = tenantStateSigner.sign(tenant.orgId ?? '', tenant.userId, {
          factoryProjectId,
          replay: replay ? JSON.stringify(replay) : undefined,
        });
        return c.redirect(signIn.authorizeUrl({ state, redirectUri }));
      },
    }),
    // The callback authenticates via the signed `state` (which carries the
    // initiating tenant) rather than the session cookie — it may
    // arrive on a different origin (the public tunnel) where the SPA's
    // host-scoped cookie is not sent.
    registerApiRoute(callbackPath, {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        if (!signIn || !tenantStateSigner) return c.redirect(errorUrl);

        const tenant = tenantStateSigner.verify(c.req.query('state'));
        const code = c.req.query('code');
        if (!tenant || !code) return c.redirect(errorUrl);
        // Without this, sending someone your own sign-in link would bind their account to you.
        if (signIn.requireSession) {
          await auth.ensureUser(loose(c));
          const current = auth.tenant(loose(c));
          if (current?.userId !== tenant.userId || (current.orgId ?? '') !== tenant.orgId) return c.redirect(errorUrl);
        }
        // Burn the state before spending the code, not after saving: a replay
        // must be refused even if the first attempt fails partway through.
        if (!consumeNonce(tenant.nonce)) return c.redirect(errorUrl);

        const account = await signIn.exchangeCode({ code, redirectUri }).catch(() => null);
        if (!account) return c.redirect(errorUrl);

        const { externalTeamId, externalUserId, externalTeamName, externalUserName } = account;
        const key = { platform: platformId, externalTeamId, externalUserId };
        const link = await accountLinks.saveAccountLink({
          ...key,
          orgId: tenant.orgId || undefined,
          userId: tenant.userId,
          externalTeamName,
          externalUserName,
        });

        // Mirrors `resolveFactoryForLink`: with no usable default and exactly
        // one factory in the org, route their sessions there now so the
        // settings picker is filled right after connecting. Best-effort — the
        // link is saved, and the dispatch path still stamps it lazily.
        if (projects && tenant.orgId) {
          const orgId = tenant.orgId;
          try {
            const current = link.defaultFactoryProjectId
              ? await projects.get({ orgId, id: link.defaultFactoryProjectId })
              : null;
            if (!current) {
              const factories = await projects.list({ orgId });
              if (factories.length === 1) {
                await accountLinks.setDefaultFactory({
                  ...key,
                  userId: tenant.userId,
                  factoryProjectId: factories[0]!.id,
                });
              }
            }
          } catch {
            // Leave the default unset; the user can still pick one in settings.
          }
        }

        const replay = parseReplayState(tenant.replay);
        if (onAccountLinked && replay) {
          void onAccountLinked(key, replay).catch(error =>
            console.warn(`[${platformId}] Could not pick up the message sent before connecting:`, error),
          );
        }

        const successPath = tenant.factoryProjectId
          ? `/factories/${encodeURIComponent(tenant.factoryProjectId)}/settings/connections/${platformId}`
          : '/settings/connections';
        return c.redirect(`${uiOrigin}${successPath}?${platformId}=connected`);
      },
    }),
    // The caller's own linked channel accounts for Connections. Tenant-scoped:
    // you only ever see your own links.
    registerApiRoute('/web/channel-accounts', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        await auth.ensureUser(loose(c));
        const tenant = auth.tenant(loose(c));
        if (!tenant) return c.json({ error: 'unauthorized' }, 401);

        const links = await accountLinks.listAccountLinksForUser(tenant.userId);
        const accounts: ConnectedChannelAccountPayload[] = links.map(link => ({
          platform: link.platform,
          externalTeamId: link.externalTeamId,
          externalUserId: link.externalUserId,
          externalTeamName: link.externalTeamName,
          externalUserName: link.externalUserName,
          defaultFactoryProjectId: link.defaultFactoryProjectId,
          linkedAt: link.linkedAt.toISOString(),
        }));
        return c.json({ platform: platformId, accounts, canConnect });
      },
    }),
    // Self-service disconnect. The storage delete is guarded by the caller's
    // tenant userId, so a known sender key alone can never sever someone
    // else's link.
    registerApiRoute('/web/channel-accounts', {
      method: 'DELETE',
      requiresAuth: false,
      handler: async c => {
        await auth.ensureUser(loose(c));
        const tenant = auth.tenant(loose(c));
        if (!tenant) return c.json({ error: 'unauthorized' }, 401);

        const body = (await c.req.json().catch(() => null)) as {
          platform?: string;
          externalTeamId?: string;
          externalUserId?: string;
        } | null;
        if (!body?.platform || !body.externalTeamId || !body.externalUserId) {
          return c.json({ error: 'platform, externalTeamId and externalUserId are required' }, 400);
        }

        const deleted = await accountLinks.deleteAccountLinkForUser({
          userId: tenant.userId,
          platform: body.platform,
          externalTeamId: body.externalTeamId,
          externalUserId: body.externalUserId,
        });
        return c.json({ deleted });
      },
    }),
    // Set (or clear, with `factoryProjectId: null`) which Factory project a
    // link's channel runs route to. The storage write is guarded by the
    // caller's tenant userId — a known sender key alone can never repoint
    // someone else's link — and a non-null factory must exist in the caller's
    // org.
    registerApiRoute('/web/channel-accounts/default-factory', {
      method: 'PATCH',
      requiresAuth: false,
      handler: async c => {
        await auth.ensureUser(loose(c));
        const tenant = auth.tenant(loose(c));
        if (!tenant) return c.json({ error: 'unauthorized' }, 401);

        const body = (await c.req.json().catch(() => null)) as {
          platform?: string;
          externalTeamId?: string;
          externalUserId?: string;
          factoryProjectId?: string | null;
        } | null;
        if (!body?.platform || !body.externalTeamId || !body.externalUserId || body.factoryProjectId === undefined) {
          return c.json(
            { error: 'platform, externalTeamId, externalUserId and factoryProjectId (nullable) are required' },
            400,
          );
        }

        if (body.factoryProjectId !== null) {
          if (!projects) return c.json({ error: 'factory routing is not configured' }, 400);
          const factory = await projects.get({ orgId: tenant.orgId ?? '', id: body.factoryProjectId });
          if (!factory) return c.json({ error: 'unknown factory' }, 400);
        }

        const updated = await accountLinks.setDefaultFactory({
          userId: tenant.userId,
          platform: body.platform,
          externalTeamId: body.externalTeamId,
          externalUserId: body.externalUserId,
          factoryProjectId: body.factoryProjectId,
        });
        return c.json({ updated });
      },
    }),
  ];
}
