import type { ChannelHandlerContext } from '@mastra/core/channels';
import { Card, CardText, Actions, LinkButton } from 'chat';

import { FACTORY_INTERACTIVE_KEY } from '../../auth.js';
import { primeTenantCredentialsForRequestContext } from '../../routes/tenant-credentials.js';
import { createSourceControlSessionLookup } from '../../session/factory-session.js';
import { threadRunBinding } from '../../session/session-threads.js';
import type { ChannelAccountLink, ChannelAccountLinkKey } from '../../storage/domains/channel-identity/base.js';
import { FACTORY_SLACK_SENDER_KEY } from '../../tools/scope.js';
import type { IntegrationContext } from '../base.js';
import { prepareSessionRunContext } from '../subscription-session.js';

import type {
  ChannelPlatform,
  HandlerMessage,
  HandlerThread,
  MessageFactories,
  StoredThread,
  ThreadProject,
} from './platform.js';
import { channelThreadSessionId, configuredSourceControls, findStoredThread, UNCLAIMED_SESSION } from './sessions.js';

/**
 * Resolve the web-UI origin for links humans open in a browser (Connect card,
 * session deep links). Prefers `MASTRACODE_PUBLIC_URL` — the origin auth
 * cookies and OAuth redirect allow-lists are registered against — over the
 * channels tunnel, which only the platform's servers need to reach.
 */
function webPublicUrl(): string | undefined {
  return process.env.MASTRACODE_PUBLIC_URL ?? process.env.MASTRACODE_CHANNELS_PUBLIC_URL;
}

/**
 * The message a Connect card turned away, carried through the connect
 * flow so it can run once the sender is connected. Unsigned on purpose: the
 * replay only runs when the message's author is the account that just
 * connected, so a forged reference can at most re-run the connecting user's
 * own message.
 */
export interface ReplayRef {
  threadId: string;
  messageId: string;
}

export function replayQuery(ref: ReplayRef): string {
  return new URLSearchParams({ thread: ref.threadId, message: ref.messageId }).toString();
}

/** Outcome of the sender-link gate for one inbound message. */
type LinkedSenderResult =
  /** Gating not configured — dispatch as before account linking existed. */
  | { status: 'ungated' }
  /** Sender unlinked — Connect card posted (when possible), do not dispatch. */
  | { status: 'blocked' }
  /** Sender linked — their tenant plus the sender key the link lives under. */
  | { status: 'linked'; link: ChannelAccountLink; key: ChannelAccountLinkKey };

/**
 * Resolve the sender's account link, replying in the thread with a "connect
 * your account" card linking into the web UI's connect flow when
 * they're unlinked. When the sender addressed the agent (a mention or a DM)
 * the reply is public, and mentions the sender in channels, so they get
 * notified and everyone else in the thread can see why the agent didn't pick
 * up the message. Other chatter in a subscribed thread only gets an ephemeral
 * card, so an unlinked teammate isn't publicly pinged for every reply. On a
 * platform without ephemeral messages it gets none: a DM for every reply is worse.
 */
export async function resolveLinkedSender(
  ctx: IntegrationContext,
  platform: Pick<ChannelPlatform, 'id' | 'name' | 'accountScope'>,
  {
    thread,
    message,
    addressed = true,
    retry,
  }: {
    thread: HandlerThread;
    message: HandlerMessage;
    /** Whether the sender addressed the agent (mention or DM). */
    addressed?: boolean;
    /**
     * What the card tells them to do once connected; messaging again by default.
     * Only clicks set it, and a click always gets a card, as a DM if need be.
     */
    retry?: string;
  },
): Promise<LinkedSenderResult> {
  const accountLinks = ctx.storage.channelIdentity;
  if (!accountLinks) return { status: 'ungated' };
  const externalUserId = message.author.userId;
  const externalTeamId = platform.accountScope(message.raw);
  // Without a team id we can't identify the workspace-scoped link; treat as
  // unlinked so a run never proceeds tenant-less.
  const key = externalTeamId ? { platform: thread.adapter.name, externalTeamId, externalUserId } : undefined;
  const link = key ? await accountLinks.getAccountLink(key) : null;
  if (link && key) return { status: 'linked', link, key };

  const publicUrl = webPublicUrl();
  // A public origin is all the card needs. The link carries no identity: the
  // web app authenticates the visitor, then the platform's sign-in proves which
  // account they control, so posting it publicly leaks nothing. Without
  // an origin, still block, just no card.
  if (publicUrl) {
    if (addressed) {
      // Name the message in the card's link, so connecting from it runs the
      // message without the sender having to ask again. The adapter has to be able
      // to read that message again.
      const replay =
        key && thread.id && message.id && thread.adapter.fetchMessage
          ? { threadId: thread.id, messageId: message.id }
          : undefined;
      await thread.post(
        buildConnectCard(publicUrl, platform, thread, { mentionUserId: message.author.userId, replay }),
      );
    } else if (retry || thread.adapter.postEphemeral) {
      await thread.postEphemeral(message.author, buildConnectCard(publicUrl, platform, thread, { retry }), {
        fallbackToDM: true,
      });
    }
  }
  return { status: 'blocked' };
}

export const retryHint = (thread: HandlerThread) => (thread.isDM ? 'message me again' : 'mention me again');

/**
 * The "connect your account" card. The link is deliberately identity-free:
 * the platform's connect route signs the visitor in, and the platform itself
 * asserts which account they control.
 */
function buildConnectCard(
  publicUrl: string,
  platform: Pick<ChannelPlatform, 'id' | 'name'>,
  thread: HandlerThread,
  { mentionUserId, replay, retry = retryHint(thread) }: { mentionUserId?: string; replay?: ReplayRef; retry?: string },
) {
  const greeting = mentionUserId && !thread.isDM ? `${thread.mentionUser(mentionUserId)} ` : '';
  const text = replay
    ? `Connect your ${platform.name} account to this Factory to use this agent. I'll pick up this message once you connect with this button.`
    : `Connect your ${platform.name} account to this Factory to use this agent, then ${retry}.`;
  return Card({
    title: 'Connect your account',
    children: [
      CardText(`${greeting}${text}`),
      Actions([
        LinkButton({
          url: `${publicUrl}/connect/${platform.id}${replay ? `?${replayQuery(replay)}` : ''}`,
          label: 'Connect account',
        }),
      ]),
    ],
  });
}

/** Outcome of factory routing for one linked sender's inbound message. */
type FactoryRouteResult =
  /** Factory routing not configured — dispatch without a factory. */
  | { status: 'ungated' }
  /** No factory resolved — prompt card posted (when possible), do not dispatch. */
  | { status: 'blocked' }
  /** The Factory project this sender's runs route to. */
  | { status: 'resolved'; factoryProjectId: string };

/**
 * Decide which Factory project a linked sender's run belongs to:
 *
 * 1. The link's `defaultFactoryProjectId`, when it still exists (a stale id —
 *    deleted factory — falls through as if unset).
 * 2. Else, the tenant's only factory, stamped back onto the link so it shows
 *    up (and stays editable) in Connected Accounts settings.
 * 3. Else — zero or several factories — a "pick a default factory" card
 *    posted publicly in the thread so the platform notifies the sender, and
 *    the run is blocked.
 */
export async function resolveFactoryForLink(
  ctx: IntegrationContext,
  platform: Pick<ChannelPlatform, 'name'>,
  {
    thread,
    link,
    key,
    retry = retryHint(thread),
  }: {
    thread: HandlerThread;
    link: ChannelAccountLink;
    key: ChannelAccountLinkKey;
    /** What the card tells them to do once they've picked; messaging again by default. */
    retry?: string;
  },
): Promise<FactoryRouteResult> {
  const { projects, channelIdentity } = ctx.storage;
  if (!projects) return { status: 'ungated' };
  // Factories are org-scoped; a personal account (no org) has none and lands
  // on the prompt below.
  const orgId = link.orgId ?? '';

  if (link.defaultFactoryProjectId) {
    const existing = await projects.get({ orgId, id: link.defaultFactoryProjectId });
    if (existing) {
      return { status: 'resolved', factoryProjectId: existing.id };
    }
  }

  const factories = orgId ? await projects.list({ orgId }) : [];
  if (factories.length === 1) {
    const only = factories[0]!;
    await channelIdentity.setDefaultFactory({ ...key, userId: link.userId, factoryProjectId: only.id });
    return { status: 'resolved', factoryProjectId: only.id };
  }

  const publicUrl = webPublicUrl();
  if (publicUrl) {
    await thread.post(
      Card({
        title: 'Pick a default factory',
        children: [
          CardText(
            factories.length === 0
              ? `Your account has no factory yet. Create one in the web app, then ${retry}.`
              : `Your account has several factories. Pick which one ${platform.name} sessions should go to, then ${retry}.`,
          ),
          Actions([
            LinkButton({
              url: `${publicUrl}/settings/connections`,
              label: 'Open settings',
            }),
          ]),
        ],
      }),
    );
  }
  return { status: 'blocked' };
}

/**
 * The Factory a run belongs to: none for a chat-only thread, the routed one for
 * a thread the session resolver has yet to create, else the existing session's.
 */
type RunFactory = { kind: 'none' } | { kind: 'new-thread' } | { kind: 'session'; resolve: () => Promise<string> };

type ExistingSessionOwnerContext =
  { status: 'ready'; runFactory: RunFactory } | { status: 'organization-mismatch' } | { status: 'access-denied' };

/** Check a linked sender against the session their conversation already has, if any. */
async function prepareExistingSessionOwnerContext(
  integration: IntegrationContext,
  platform: Pick<ChannelPlatform, 'name'>,
  thread: HandlerThread,
  ctx: ChannelHandlerContext,
  link: ChannelAccountLink,
  options: {
    requireStoredThread: boolean;
    /** Already looked up by the caller; `null` means it doesn't exist. */
    storedThread?: StoredThread | null;
  },
): Promise<ExistingSessionOwnerContext> {
  const sourceControls = configuredSourceControls(integration);
  if (sourceControls.length === 0 && !options.requireStoredThread) {
    return { status: 'ready', runFactory: { kind: 'none' } };
  }

  const storedThread =
    options.storedThread !== undefined ? options.storedThread : await findStoredThread(ctx.mastra, thread);
  if (!storedThread) {
    if (options.requireStoredThread) {
      throw new Error(`Could not resolve the internal ${platform.name} thread for ${thread.id}.`);
    }
    return { status: 'ready', runFactory: sourceControls.length === 0 ? { kind: 'none' } : { kind: 'new-thread' } };
  }
  if (sourceControls.length === 0 || storedThread.resourceId.startsWith('channel:')) {
    return { status: 'ready', runFactory: { kind: 'none' } };
  }
  return prepareRepoBackedSession(integration, platform, storedThread, ctx, link);
}

/** Check the sender against a repo-backed thread's session, and run as that session's owner. */
async function prepareRepoBackedSession(
  integration: IntegrationContext,
  platform: Pick<ChannelPlatform, 'name'>,
  storedThread: StoredThread,
  ctx: ChannelHandlerContext,
  link: ChannelAccountLink,
): Promise<ExistingSessionOwnerContext> {
  const workItems = integration.runtime?.workItems;
  const sessions = createSourceControlSessionLookup(configuredSourceControls(integration));
  const memory = await ctx.mastra?.getStorage()?.getStore('memory');
  const resolved = await channelThreadSessionId(
    sessions,
    storedThread,
    async threadId => memory?.getThreadById({ threadId }),
    workItems,
  );
  if (resolved === UNCLAIMED_SESSION) return { status: 'access-denied' };
  const sessionId = resolved ?? storedThread.resourceId;
  const sessionRow = await sessions.getBySessionId(sessionId);
  const { orgId, userId } = link;
  if (sessionRow && sessionRow.orgId === orgId && sessionRow.visibility === 'private' && sessionRow.userId !== userId) {
    return { status: 'access-denied' };
  }
  if (!orgId) {
    throw new Error(
      `Could not authorize the owner of ${platform.name} Factory session ${sessionId}: the sender's account link has no organization.`,
    );
  }

  const preparation = await prepareSessionRunContext(
    ctx.requestContext,
    sessionId,
    { sessions },
    { expectedOrgId: orgId },
  );
  if (preparation === 'organization-mismatch') return { status: preparation };
  if (preparation !== 'prepared') {
    const reason =
      preparation === 'session-not-found'
        ? 'no source-control session row exists for it, or its project repository row is missing'
        : 'its source-control session row has no organization';
    throw new Error(`Could not authorize the owner of ${platform.name} Factory session ${sessionId}: ${reason}.`);
  }
  const sessionFactoryId = sessionRow?.factoryProjectId;
  if (!sessionFactoryId) return { status: 'ready', runFactory: { kind: 'none' } };
  const resolve = async () => {
    const binding = await threadRunBinding(workItems, {
      orgId,
      resourceId: storedThread.resourceId,
      sessionId,
      threadId: storedThread.id,
    });
    return binding?.factoryProjectId ?? sessionFactoryId;
  };
  return { status: 'ready', runFactory: { kind: 'session', resolve } };
}

/** The projects a linked sender's run concerns; `ungated` when Factory routing isn't configured. */
type RunRoute =
  | { status: 'ungated' }
  | { status: 'blocked' }
  | { status: 'resolved'; routedProjectId: string; homeProjectId?: string };

/**
 * A thread with a project of its own routes there, as the resource resolver
 * does, without asking the sender for a default; other threads use the sender's default.
 */
async function routeRun(
  integration: IntegrationContext,
  platform: Pick<ChannelPlatform, 'name'>,
  {
    thread,
    link,
    key,
    project,
    retry,
  }: {
    thread: HandlerThread;
    link: ChannelAccountLink;
    key: ChannelAccountLinkKey;
    project?: ThreadProject | null;
    retry?: string;
  },
): Promise<RunRoute> {
  const { projects } = integration.storage;
  if (projects && project && project.orgId === link.orgId) {
    const threadProject = await projects.get({ orgId: project.orgId, id: project.factoryProjectId });
    if (threadProject) {
      // The sender's own project stays their home, even when the thread's project routes the run.
      return { status: 'resolved', routedProjectId: threadProject.id, homeProjectId: link.defaultFactoryProjectId };
    }
  }
  const route = await resolveFactoryForLink(integration, platform, { thread, link, key, retry });
  if (route.status !== 'resolved') return route;
  return { status: 'resolved', routedProjectId: route.factoryProjectId, homeProjectId: route.factoryProjectId };
}

function messageFactories(
  { storage: { projects } }: IntegrationContext,
  link: ChannelAccountLink,
  runFactory: RunFactory,
  route: RunRoute,
): MessageFactories {
  if (!projects || route.status !== 'resolved') return {};
  const { routedProjectId, homeProjectId } = route;
  const load = async (id: string) => (await projects.get({ orgId: link.orgId ?? '', id })) ?? undefined;
  const factories: MessageFactories = {};
  if (runFactory.kind === 'session') factories.run = async () => load(await runFactory.resolve());
  if (runFactory.kind === 'new-thread') factories.run = () => load(routedProjectId);
  if (homeProjectId) factories.home = () => load(homeProjectId);
  return factories;
}

/** A sender who may run: their link, unless account linking isn't configured, and the Factories involved. */
export interface GatedSender {
  link?: ChannelAccountLink;
  factories: MessageFactories;
}

/**
 * Run the account-link + factory-routing gates for one inbound message.
 * Returns `null` when the run must not dispatch (a prompt card was posted
 * where possible); otherwise the linked sender, if any, and a lookup of the
 * Factory the run belongs to (see {@link RunFactory}).
 */
export async function gateDispatch(
  integration: IntegrationContext,
  platform: Pick<ChannelPlatform, 'id' | 'name' | 'accountScope'>,
  thread: HandlerThread,
  message: HandlerMessage,
  ctx: ChannelHandlerContext,
  options: {
    requireStoredThread: boolean;
    storedThread?: StoredThread | null;
    addressed?: boolean;
    retry?: string;
    /** The project this thread belongs to; it routes the run for a same-org sender. */
    project?: ThreadProject | null;
  },
): Promise<GatedSender | null> {
  const { addressed, retry, project } = options;
  const sender = await resolveLinkedSender(integration, platform, { thread, message, addressed, retry });
  if (sender.status === 'blocked') return null;
  if (sender.status === 'ungated') return { factories: {} };
  // Linked senders must also route to a Factory project before a run starts.
  const { link, key } = sender;
  // Stamp the tenant on the run's request context — the single seam
  // `resolveCredentialStore` reads to load this sender's model credentials.
  // This belongs to the link, not to the routing: a linked sender whose
  // factory routing comes back `ungated` still exits below and dispatches, so
  // stamping only in the routed branch would silently run them on default
  // credentials.
  ctx.requestContext.set('user', { id: link.userId, organizationId: link.orgId });
  const ownerContext = await prepareExistingSessionOwnerContext(integration, platform, thread, ctx, link, options);
  if (ownerContext.status === 'access-denied') {
    await thread.post('This private Factory session belongs to another user.');
    return null;
  }
  if (ownerContext.status === 'organization-mismatch') {
    await thread.post('This thread belongs to a Factory session in another organization.');
    return null;
  }
  // Credential resolution reads an in-memory snapshot that only priming
  // fills, so prime whichever tenant now owns the run (the sender, or the
  // existing session's owner) — otherwise a cold snapshot after a restart
  // fails the run until that user happens to hit the web UI.
  await primeTenantCredentialsForRequestContext(ctx.requestContext);

  const route = await routeRun(integration, platform, { thread, link, key, project, retry });
  if (route.status === 'blocked') return null;
  if (route.status === 'resolved' && link.orgId) {
    // The model runs with the session owner's credentials, but Factory tools
    // must act as the authenticated sender, not the session owner.
    ctx.requestContext.set(FACTORY_SLACK_SENDER_KEY, { userId: link.userId, orgId: link.orgId });
    ctx.requestContext.set(FACTORY_INTERACTIVE_KEY, true);
  }
  return { link, factories: messageFactories(integration, link, ownerContext.runFactory, route) };
}
