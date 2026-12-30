import { migratePersistedModelSelection } from '@mastra/core/agent-controller';
import { channelThreadLinkClaimed, ChannelSessionRejectedError, markNewChannelThread } from '@mastra/core/channels';
import type {
  ChannelHandler,
  ChannelHandlerContext,
  ChannelHandlers,
  ChannelSessionResolve,
  ChannelSessionStart,
  ResolveResourceId,
  ResolveThreadId,
  SlashCommandChannelHandler,
} from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';
import { createSlackAdapter } from '@mastra/slack';
import type { SlackAdapterChannelConfig } from '@mastra/slack';
import { Card, CardText, Actions, LinkButton } from 'chat';
import type { Chat } from 'chat';
import { FACTORY_INTERACTIVE_KEY } from '../../../auth.js';

import {
  primeTenantCredentialsForRequestContext,
  primeTenantCredentialsForTenant,
} from '../../../routes/tenant-credentials.js';
import {
  createSourceControlSessionLookup,
  FactorySourceControlConflictError,
  hydrateFactorySession,
  resolveFactorySessionModel,
  resolveFactorySourceControl,
  resolvePrimaryEnvironmentRepository,
} from '../../../session/factory-session.js';
import { readRequestContextOrgId, seedSessionOrg } from '../../../session/org-seed.js';
import {
  isRunBound,
  memoryResourceOf,
  sessionStampCounts,
  threadRunBinding,
} from '../../../session/session-threads.js';
import type { SessionRunBindings } from '../../../session/session-threads.js';
import type {
  ChannelAccountLink,
  ChannelAccountLinkKey,
  ChannelIdentityStorage,
} from '../../../storage/domains/channel-identity/base.js';
import type { ModelDefaultsStorage } from '../../../storage/domains/model-defaults/base.js';
import type { FactoryProjectsStorage } from '../../../storage/domains/projects/base.js';
import type { SourceControlStorageHandle } from '../../../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../../../storage/domains/work-items/base.js';
import { FACTORY_SLACK_SENDER_KEY } from '../../../tools/scope.js';
import { ALERT_THREAD_CONTEXT_KEY, ALERT_THREAD_SETTING } from '../../alerts/mention.js';
import type { AlertThreadCard, AlertThreads } from '../../alerts/mention.js';
import type { FactoryChannelsConfig } from '../../base.js';
import { prepareSessionRunContext } from '../../subscription-session.js';
import { slackRunErrorCard } from '../run-error-card.js';

import { slackConnectUrl } from './connect-route.js';
import type { SlackReplayRef } from './connect-route.js';
import { transcribeVoiceClips, voiceClipFailureCard } from './voice-clips.js';
import type { VoiceClipDeps, VoiceClipFactories } from './voice-clips.js';

// Derive the thread/message types from the core handler signature rather than
// importing them from `chat` directly: mc-web can resolve a different `chat`
// version than @mastra/core, and the two `Thread`/`Message` declarations are
// structurally incompatible (private fields). Using the handler's own types
// keeps everything on one version.
type HandlerThread = Parameters<ChannelHandler>[0];
type HandlerMessage = Parameters<ChannelHandler>[1];
/** What the gate needs of a conversation. A slash command has a channel but no thread. */
type GateThread = Pick<
  HandlerThread,
  'adapter' | 'channelId' | 'id' | 'isDM' | 'mentionUser' | 'post' | 'postEphemeral'
>;

const SLACK_REQUEST_TIMEOUT_MS = 15_000;

class SlackSessionStartError extends Error {}

/** Dependencies the Slack channel handlers close over, injected from the web entry. */
interface SlackChannelDeps extends VoiceClipDeps {
  /**
   * Finds the Mastra Alerts card a Slack thread belongs to, so a mention in an alert's thread is
   * noted on that card and its session starts in the card's Factory project, told about the card.
   */
  alertThreads?: AlertThreads;
  /**
   * The factory's reverse-index store mapping a Slack sender to a Mastra
   * tenant. When provided, inbound messages from an unlinked sender are not
   * dispatched — the run only proceeds (with the sender's tenant stamped on
   * the request context) once they've linked their account. Unlinked senders
   * get an ephemeral "connect your account" card instead.
   */
  accountLinks?: ChannelIdentityStorage;
  /**
   * Storage handle of the integration that owns source control
   * (`IntegrationContext.storage.sourceControlOwner`). Used to make new Slack
   * threads repo-backed: when the sender is linked and their factory has a
   * repository, the thread's resourceId becomes a Factory user-session id (repo
   * cloned on a `slack/{threadTs}` branch) instead of the chat-only
   * `channel:...` id. It also lets a started session read back the project it
   * belongs to. Nothing here is provider-specific — the connection is matched
   * by the handle's own `integrationId`. Absent (no source-control integration
   * registered) → chat-only sessions as before.
   */
  sourceControl?: SourceControlStorageHandle;
  /** Registered source-control partitions used to select the provider linked to each Factory project. */
  sourceControls?: readonly SourceControlStorageHandle[];
  /**
   * Model-defaults domain. When provided, a new repo-backed session starts on
   * the linked sender's default model before the factory's shared default. Read
   * once, when the thread's build model is first chosen; the choice is persisted
   * on the thread and never re-resolved. Unset → the factory default, as before.
   */
  modelDefaults?: ModelDefaultsStorage;
  /** Factory work-items domain, used to resolve which run binding owns a Slack thread. */
  workItems?: WorkItemsStorage;
  /** Id of the controller these channels run on, which core stores as the owner of its threads. */
  controllerId?: string;
  /**
   * Factory projects domain. When provided (alongside `accountLinks`), a
   * linked sender's run must also resolve to a Factory project before it
   * dispatches: their link's default factory, else their tenant's only
   * factory (stamped back onto the link), else a "pick a default factory"
   * card posted in the thread and no run. Unset → no factory routing (runs
   * dispatch as before). The run's Factory also decides whose model and key
   * transcribe a voice clip.
   */
  projects?: FactoryProjectsStorage;
  /** Overrides applied to the Slack channel adapter entry. */
  adapterOptions?: SlackAdapterChannelConfig;
}

function configuredSourceControls(deps: SlackChannelDeps): readonly SourceControlStorageHandle[] {
  return deps.sourceControls ?? (deps.sourceControl ? [deps.sourceControl] : []);
}

/**
 * Read the Slack team id off a raw platform payload (Events API envelope or
 * slash-command body — both carry `team_id`), duck-typed to build the
 * workspace-scoped account-link key.
 */
function rawTeamId(rawPayload: unknown): string | undefined {
  if (!rawPayload || typeof rawPayload !== 'object') return undefined;
  const raw = rawPayload as { team_id?: unknown; team?: unknown };
  if (typeof raw.team_id === 'string' && raw.team_id) return raw.team_id;
  if (typeof raw.team === 'string' && raw.team) return raw.team;
  if (raw.team && typeof raw.team === 'object') {
    const id = (raw.team as { id?: unknown }).id;
    if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

/**
 * The Slack team id survives onto a normalized chat Message only on
 * `message.raw` (the Slack Events API envelope).
 */
function slackTeamId(message: HandlerMessage): string | undefined {
  return rawTeamId(message.raw);
}

/**
 * Resolve the web-UI origin for links humans open in a browser (Connect card,
 * session deep links). Prefers `MASTRACODE_PUBLIC_URL` — the origin auth
 * cookies and OAuth redirect allow-lists are registered against — over the
 * channels tunnel, which only Slack's servers need to reach.
 */
function webPublicUrl(): string | undefined {
  return process.env.MASTRACODE_PUBLIC_URL ?? process.env.MASTRACODE_CHANNELS_PUBLIC_URL;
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
 * your account" card linking into the web UI's Slack-connect flow when
 * they're unlinked. When the sender addressed the agent (a mention or a DM)
 * the reply is public, and mentions the sender in channels, so they get
 * notified and everyone else in the thread can see why the agent didn't pick
 * up the message. Other chatter in a subscribed thread only gets an ephemeral
 * card, so an unlinked teammate isn't publicly pinged for every reply.
 */
export async function resolveLinkedSender({
  thread,
  message,
  accountLinks,
  addressed = true,
  retry,
}: {
  thread: GateThread;
  message: HandlerMessage;
  accountLinks?: ChannelIdentityStorage;
  /** Whether the sender addressed the agent (mention or DM). */
  addressed?: boolean;
  /** What the card tells them to do once connected; messaging again by default. */
  retry?: string;
}): Promise<LinkedSenderResult> {
  if (!accountLinks) return { status: 'ungated' };
  const platform = thread.adapter.name;
  const externalUserId = message.author.userId;
  const externalTeamId = slackTeamId(message);
  // Without a team id we can't identify the workspace-scoped link; treat as
  // unlinked so a run never proceeds tenant-less.
  const key = externalTeamId ? { platform, externalTeamId, externalUserId } : undefined;
  const link = key ? await accountLinks.getAccountLink(key) : null;
  if (link && key) return { status: 'linked', link, key };

  const publicUrl = webPublicUrl();
  // A public origin is all the card needs. The link carries no identity: the
  // web app authenticates the visitor, then Slack's OIDC flow proves which
  // Slack account they control, so posting it publicly leaks nothing. Without
  // an origin, still block, just no card.
  if (publicUrl) {
    if (addressed) {
      // Name the message in the card's link, so connecting from it runs the
      // message without the sender having to ask again.
      const replay = key && thread.id && message.id ? { threadId: thread.id, messageId: message.id } : undefined;
      await thread.post(buildConnectCard(publicUrl, thread, { mentionUserId: message.author.userId, replay }));
    } else {
      await thread.postEphemeral(message.author, buildConnectCard(publicUrl, thread, { retry }), {
        fallbackToDM: true,
      });
    }
  }
  return { status: 'blocked' };
}

const retryHint = (thread: GateThread) => (thread.isDM ? 'message me again' : 'mention me again');

/**
 * The "connect your account" card. The link is deliberately identity-free —
 * `/connect/slack` sends the visitor to Connections, where "Connect Slack"
 * runs the OIDC flow and Slack itself asserts the (team, user) pair.
 */
function buildConnectCard(
  publicUrl: string,
  thread: GateThread,
  {
    mentionUserId,
    replay,
    retry = retryHint(thread),
  }: { mentionUserId?: string; replay?: SlackReplayRef; retry?: string },
) {
  const greeting = mentionUserId && !thread.isDM ? `${thread.mentionUser(mentionUserId)} ` : '';
  const text = replay
    ? `Connect your Slack account to this Factory to use this agent. I'll pick up this message once you connect with this button.`
    : `Connect your Slack account to this Factory to use this agent, then ${retry}.`;
  return Card({
    title: 'Connect your account',
    children: [
      CardText(`${greeting}${text}`),
      Actions([
        LinkButton({
          url: slackConnectUrl(publicUrl, replay),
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
 *    posted publicly in the thread so Slack notifies the sender, and the run is
 *    blocked.
 */
export async function resolveFactoryForLink({
  thread,
  link,
  key,
  accountLinks,
  projects,
  retry = retryHint(thread),
}: {
  thread: GateThread;
  link: ChannelAccountLink;
  key: ChannelAccountLinkKey;
  accountLinks: ChannelIdentityStorage;
  projects?: FactoryProjectsStorage;
  /** What the card tells them to do once they've picked; messaging again by default. */
  retry?: string;
}): Promise<FactoryRouteResult> {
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
    await accountLinks.setDefaultFactory({ ...key, userId: link.userId, factoryProjectId: only.id });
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
              : `Your account has several factories. Pick which one Slack sessions should go to, then ${retry}.`,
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
 * Deterministic per-thread branch name: `slack/{threadTs}` with characters
 * outside the sandbox git-ref allow-list (`[A-Za-z0-9_./-]`, and `.` for
 * readability) mapped to `-`. `thread.id` is `{channelId}:{threadTs}`
 * (platform-prefixed on handler threads) — the trailing segment is the ts.
 *
 * Top-level DM and channel conversations use the empty-threadTs thread form,
 * so the trailing segment can be empty; a bare `slack/` is not a valid git
 * ref. Fall back to the last non-empty segment (the channel id): one
 * deterministic branch per top-level conversation.
 *
 * Core keeps a channel's slash commands in a thread of their own, whose id is the bare channel id.
 * They get a branch of their own too: sharing the top-level conversation's would give two threads
 * one session, and the second thread would be stored without any.
 */
function threadBranch(thread: Pick<GateThread, 'id' | 'channelId'>): string {
  const segments = thread.id.split(':');
  const tail = segments.findLast(segment => segment.length > 0) ?? thread.id;
  const command = thread.id === thread.channelId ? 'command-' : '';
  return `slack/${command}${tail.replace(/[^A-Za-z0-9_/-]/g, '-')}`;
}

/** The SDK leaves `isDM` unset on a slash command's channel, so the adapter decides. */
function isDirectMessage(thread: Pick<GateThread, 'id' | 'adapter' | 'isDM'>): boolean {
  return thread.adapter.isDM?.(thread.id) ?? thread.isDM;
}

/**
 * Whether a session on a DM's branch belongs to a command: commands used to share that branch, and
 * their sessions were visible to the organization. A DM's own session starts private and stays so.
 */
function heldByOldCommand(session: { visibility?: string }): boolean {
  return session.visibility === 'org';
}

/** The branch of a DM whose first choice is held by an old command session. */
const dmBranch = (branch: string) => `${branch}-dm`;

/**
 * Give a DM's thread the session row it was stored without, because an old command session held its
 * branch. Only for a thread on the sender's own memory, which nobody else can write to, and only
 * while that command session is there to explain the missing row. It explains a deleted row just as
 * well: someone who deleted such a DM's session gets it back, with the same id and history, on their
 * next message.
 */
async function restoreDmSession(
  deps: SlackChannelDeps,
  thread: GateThread,
  stored: { id: string; resourceId: string },
  sender: { orgId: string; userId: string },
): Promise<void> {
  if (!deps.projects || !isDirectMessage(thread) || stored.resourceId !== sender.userId) return;
  const branch = threadBranch(thread);
  for (const { id: factoryProjectId } of await deps.projects.list({ orgId: sender.orgId })) {
    for (const { sessions } of configuredSourceControls(deps)) {
      const command = await sessions.getForBranch({ factoryProjectId, userId: sender.userId, branch });
      if (!command?.projectRepositoryId || !heldByOldCommand(command)) continue;
      await sessions.create({
        sessionId: stored.id,
        projectRepositoryId: command.projectRepositoryId,
        factoryProjectId,
        orgId: sender.orgId,
        userId: sender.userId,
        branch: dmBranch(branch),
        baseBranch: command.baseBranch,
        visibility: 'private',
      });
      return;
    }
  }
}

/**
 * Session ids of repo-backed Slack threads, keyed by the message that started
 * them. The resourceId resolver records the session it found or created; the
 * thread-id resolver, which core runs next for the same message, names the new
 * thread after it.
 */
export type SlackStartedSessions = WeakMap<object, string>;

/**
 * Resolve the resourceId for a NEW Slack channel thread. A linked sender whose
 * factory has a repository gets a Factory session. A channel thread belongs to
 * the Factory: its resourceId is the Factory id, so the thread shares the
 * Factory's memory. A DM is private to the sender, so it runs under the
 * sender's user id and shares memory with their own sessions. The session id is recorded in `startedSessions` for the
 * thread-id resolver. The controller
 * session then materializes the repo sandbox via the factory's dynamic
 * workspace (clone + PAT), the session shows up in the web Sessions list, and
 * View Session deep-links land on the normal workspace route.
 *
 * A gated deployment refuses a thread it cannot place, rather than falling back
 * to a chat-only session: a repo-backed thread is the whole point of the
 * integration, and answering in a chat-only one would run the sender's request
 * in no project, on the SDK's built-in defaults. A linked sender whose project
 * cannot start a session gets an actionable error in Slack; the dispatch gate
 * handles unlinked or unrouted senders before this hook runs.
 * The hook only runs when a NEW thread is actually created (`getOrCreateThread`
 * resolves the owner lazily), so an established conversation is never touched:
 * it keeps its session, its model, and its history.
 *
 * The chat-only `channel:...` id survives for two cases where refusing would be
 * wrong: a deployment that cannot produce a repo-backed thread at all (no
 * account linking, no projects, or no source-control integration registered),
 * and a message carrying no sender id. In both, a `channel:` thread is the only
 * shape a session can take.
 *
 * Pure lookups only — cards for unlinked/unrouted senders are the dispatch
 * gate's job; this hook must never post.
 */
export function createChannelResourceIdResolver(
  deps: SlackChannelDeps,
  startedSessions: SlackStartedSessions = new WeakMap(),
): ResolveResourceId {
  const { accountLinks, projects } = deps;
  const sourceControls = configuredSourceControls(deps);
  return async ({ platform, thread, message }) => {
    // NOT the hook's `defaultResourceId`: configuring a custom resolver
    // bypasses AgentControllerChannels' own `channel:{thread.id}` derivation
    // (agent-controller-channels.ts `resolveChannelResourceId`), and the base
    // default is the per-USER memory key. Chat-only fallbacks must stay
    // per-thread, so reproduce the controller default here.
    const chatOnlyResourceId = `channel:${thread.id}`;
    // A deployment with no account linking, no projects, or no source-control
    // integration cannot produce a repo-backed thread at all, so a `channel:`
    // thread is the only shape it has. Every refusal below is a different thing
    // entirely: a sender the bot cannot place, in a deployment that can.
    if (!accountLinks || !projects || sourceControls.length === 0) return chatOnlyResourceId;
    // No sender id at all — a malformed message, not a sender the host turned
    // away. There is nothing to place, so give it the per-thread memory key.
    if (!message.author.userId) return chatOnlyResourceId;

    const externalTeamId = rawTeamId(message.raw);
    if (!externalTeamId) {
      throw new ChannelSessionRejectedError('No Slack workspace id on the message — the sender cannot be identified');
    }
    try {
      const link = await accountLinks.getAccountLink({
        platform,
        externalTeamId,
        externalUserId: message.author.userId,
      });
      if (!link) {
        throw new ChannelSessionRejectedError(
          `Slack sender ${message.author.userId} is not linked to a Factory account`,
        );
      }

      // Same chain as `resolveFactoryForLink`, minus prompts/stamping: the
      // dispatch gate has already run (and stamped a lone factory) by the
      // time a new thread is created, so this is a read-only re-resolve.
      const orgId = link.orgId ?? '';
      let factoryProjectId: string | undefined;
      const alertCard = await findAlertThreadCard(deps, { teamId: externalTeamId, threadId: thread.id });
      if (alertCard && alertCard.orgId === orgId) {
        factoryProjectId = alertCard.factoryProjectId;
      } else if (link.defaultFactoryProjectId && (await projects.get({ orgId, id: link.defaultFactoryProjectId }))) {
        factoryProjectId = link.defaultFactoryProjectId;
      } else if (orgId) {
        const factories = await projects.list({ orgId });
        if (factories.length === 1) factoryProjectId = factories[0]!.id;
      }
      if (!factoryProjectId) {
        throw new ChannelSessionRejectedError(`Linked Slack sender ${message.author.userId} has no Factory project`);
      }

      // Linked and routed, so a repo-backed session is not a preference: with no
      // repository to work in there is no thread to start, and starting one
      // anyway would answer in a project the sender never picked, on the SDK's
      // built-in defaults.
      const sourceControl = await resolveFactorySourceControl({ sourceControls, orgId, factoryProjectId });
      if (!sourceControl) {
        const connections = await Promise.all(
          sourceControls.map(sourceControl => sourceControl.connections.list({ orgId, factoryProjectId })),
        );
        throw new SlackSessionStartError(
          connections.some(rows => rows.length > 0)
            ? 'Could not start a session: link a repository to this Factory project.'
            : 'Could not start a session: connect source control to this Factory project.',
        );
      }
      // The session's link is the factory's position-1 environment
      // repository (D1); the sandbox boots every environment repository.
      const repo = await resolvePrimaryEnvironmentRepository({ sourceControl, orgId, factoryProjectId });
      if (!repo.found) {
        throw new SlackSessionStartError(
          repo.reason === 'connection'
            ? 'Could not start a session: connect source control to this Factory project.'
            : 'Could not start a session: link a repository to this Factory project.',
        );
      }

      const isDM = isDirectMessage(thread);
      let branch = threadBranch(thread);
      const memoryResourceId = isDM ? link.userId : factoryProjectId;
      // Attributed to the Slack sender, not to whoever connected the repository:
      // unlike an autonomous rule run, a Slack thread has a real interactive user.
      // Keyed by factory, not by link: the thread's session stays found when the
      // position-1 repository changes between two messages.
      const findSession = () => sourceControl.sessions.getForBranch({ factoryProjectId, userId: link.userId, branch });
      let existing = await findSession();
      if (isDM && existing && heldByOldCommand(existing)) {
        branch = dmBranch(branch);
        existing = await findSession();
      }
      if (existing) {
        startedSessions.set(message, existing.sessionId);
        return memoryResourceId;
      }
      const session = await sourceControl.sessions.create({
        sessionId: globalThis.crypto.randomUUID(),
        projectRepositoryId: repo.projectRepositoryId,
        factoryProjectId,
        orgId,
        userId: link.userId,
        branch,
        baseBranch: repo.baseBranch,
        // DMs are the only private origin; channel threads are org-visible.
        visibility: isDM ? 'private' : 'org',
      });
      startedSessions.set(message, session.sessionId);
      return memoryResourceId;
    } catch (error) {
      if (error instanceof ChannelSessionRejectedError || error instanceof SlackSessionStartError) throw error;
      if (error instanceof FactorySourceControlConflictError) {
        throw new SlackSessionStartError(
          'Could not start a session: this Factory project has repositories from more than one source-control provider.',
          { cause: error },
        );
      }
      console.error('[slack] failed to start repo-backed session for thread', thread.id, error);
      throw new SlackSessionStartError('Could not start a session right now. Please try again later.', {
        cause: error,
      });
    }
  };
}

/**
 * Thread id for a NEW Slack channel thread. Repo-backed threads take the
 * session id AS their thread id, matching the web convention
 * (FactoryStartCoordinator seeds threads with threadId = sessionId) so
 * `/workspaces/{sessionId}/threads/{sessionId}` resolves Slack-created
 * sessions exactly like web-created ones — no `?sessionId=` override needed.
 * Chat-only threads keep the default random id: their `channel:...`
 * resourceId is a memory key, not a unique thread id.
 */
export function createChannelThreadIdResolver(startedSessions: SlackStartedSessions): ResolveThreadId {
  return ({ message, defaultThreadId }) => startedSessions.get(message) ?? defaultThreadId;
}

/**
 * The Factory session a repo-backed Slack thread belongs to. A thread under
 * the Factory resource is stamped with its session id (the startup migration
 * stamps threads it moved there). An unmigrated thread runs under its session
 * id as its resource, and a newer thread is named after its session. A stamp
 * or thread id only counts under that session's memory resource; a thread
 * named after a session it can't claim is refused. With no session row for
 * either, the thread is addressed by its own id and fails authorization like
 * any session without a row.
 */
const UNCLAIMED_SESSION = Symbol('unclaimed-session');

async function slackThreadSessionId(
  sessions: ReturnType<typeof createSourceControlSessionLookup>,
  thread: { id: string; resourceId: string; metadata?: Record<string, unknown> },
  loadThread: (threadId: string) => Promise<{ resourceId: string } | null | undefined>,
  runs: SessionRunBindings | undefined,
): Promise<string | null | typeof UNCLAIMED_SESSION> {
  if (thread.resourceId.startsWith('channel:')) return null;
  // Stamps and thread ids are client-writable: a session only claims a thread
  // under its own memory resource.
  const claims = async (sessionId: string) => {
    const row = await sessions.getBySessionId(sessionId);
    if (!row) return false;
    // A stamp only counts where the session's stamps are trusted.
    if (sessionId !== thread.id && !sessionStampCounts(row, thread.resourceId)) return false;
    const own = sessionId === thread.id ? thread : await loadThread(sessionId);
    return thread.resourceId === memoryResourceOf(row, own, await isRunBound(row, runs));
  };
  const stamped = thread.metadata?.factorySessionId;
  if (typeof stamped === 'string' && stamped && (await claims(stamped))) return stamped;
  if (await sessions.getSourceControlBySessionId(thread.resourceId)) return thread.resourceId;
  if (await claims(thread.id)) return thread.id;
  if (await sessions.getBySessionId(thread.id)) return UNCLAIMED_SESSION;
  // With no session row the thread is its own session: falling back to the
  // resource would put every such thread under the Factory (or a sender) into
  // one shared session.
  return thread.id;
}

/** Create channel sessions with their Factory ownership present in initial controller state. */
export function createChannelSessionResolver(deps: SlackChannelDeps): ChannelSessionResolve {
  const sourceControlSessions = createSourceControlSessionLookup(configuredSourceControls(deps));
  return async ({ controller, thread, requestContext }) => {
    // A session-bound Slack thread is addressed by its Factory session id and
    // runs under the thread's resource (the Factory). A chat-only thread is its
    // own session, addressed by its `channel:` resource.
    // Approval clicks pass the thread without its metadata; load the stored
    // thread whenever the session stamp is missing so a migrated thread's
    // stamp is read.
    const stamped = (thread as { metadata?: Record<string, unknown> }).metadata?.factorySessionId;
    const stored =
      stamped || thread.resourceId.startsWith('channel:')
        ? thread
        : ((await controller.queryThreadById({ threadId: thread.id })) ?? thread);
    const resolved = await slackThreadSessionId(
      sourceControlSessions,
      stored,
      threadId => controller.queryThreadById({ threadId }),
      deps.workItems,
    );
    if (resolved === UNCLAIMED_SESSION) {
      throw new Error(`Slack thread ${thread.id} is named after a Factory session it doesn't belong to.`);
    }
    const sessionId = resolved ?? thread.resourceId;
    const sourceControl = sessionId.startsWith('channel:')
      ? null
      : await sourceControlSessions.getSourceControlBySessionId(sessionId);
    const session = sourceControl ? await sourceControl.sessions.getBySessionId(sessionId) : null;
    return controller.createSession({
      id: sessionId,
      ownerId: controller.id,
      resourceId: thread.resourceId,
      // Bind the Slack-created thread itself. Without it the session
      // auto-selects (or creates) another thread and is switched onto this one later.
      threadId: thread.id,
      requestContext,
      ...(session?.factoryProjectId ? { tags: { factoryProjectId: session.factoryProjectId } } : {}),
    });
  };
}

/**
 * Apply the factory's configuration to a Slack-created session the first time
 * its thread reaches the controller.
 *
 * Without this, Slack uses the SDK's built-in mode default, which may be for
 * a provider the factory hasn't connected. Web kickoff already applies the
 * factory default; this does the same for Slack.
 *
 * Only repo-backed threads are configured. Their resourceId IS the Factory
 * session id, which the source-control rows turn back into a project — a
 * chat-only `channel:...` id names no project, so there is nothing to read.
 *
 * The model this session starts on is picked here, once, from the project's
 * effective model scope for a session: the Factory default or the durable session owner's
 * default, else the SDK's built-in model. The choice is persisted on the thread
 * as `currentModelId`, so it outlives the process that made it.
 *
 * The model resolution is skipped on a session that already has a model
 * persisted on the thread. That is the durable record of a deliberate choice —
 * either an earlier start or a user's own switch — and re-applying a preference
 * over it would undo the user's selection every time the process restarts.
 */
export function createChannelSessionStartHook(deps: SlackChannelDeps): ChannelSessionStart {
  const { projects, modelDefaults } = deps;
  const sourceControlSessions = createSourceControlSessionLookup(configuredSourceControls(deps));
  return async ({ session, thread, requestContext }) => {
    // Seed the tenant org above every guard below. `gateDispatch` stamps it on
    // the message's request context before the session exists, so this needs no
    // storage read — which matters, because the model lookups below deliberately
    // skip storage on a restarted session. A channel-only thread and a thread
    // whose dispatch was ungated both land here with no org and are marked
    // unresolved rather than being left to look like a local session.
    await seedSessionOrg(session, readRequestContextOrgId(requestContext));

    if (!projects) return;
    if (thread.resourceId.startsWith('channel:')) return;

    const sessionId = session.identity.getId();
    const sourceControl = await sourceControlSessions.getSourceControlBySessionId(sessionId);
    if (!sourceControl) return;
    const sourceSession = await sourceControl.sessions.getBySessionId(sessionId);
    if (!sourceSession?.factoryProjectId) return;
    const binding = await threadRunBinding(deps.workItems, {
      orgId: sourceSession.orgId,
      resourceId: session.identity.getResourceId(),
      sessionId,
      threadId: session.thread.getId(),
    });
    const owner = {
      factoryProjectId: binding?.factoryProjectId ?? sourceSession.factoryProjectId,
      orgId: sourceSession.orgId,
      userId: sourceSession.userId,
    };

    const sessionModel = await resolveFactorySessionModel({
      projects,
      modelDefaults,
      factoryProjectId: owner.factoryProjectId,
      orgId: owner.orgId,
      ownerUserId: owner.userId,
      context: binding ? 'run' : 'session',
    });

    // Repo-backed Slack sessions use the source-control row's durable owner,
    // never the sender, for both model and credential scope.
    await session.state.set({
      factoryProjectId: owner.factoryProjectId,
      factoryModelScope: sessionModel.modelScope,
      factoryOwnerUserId: owner.userId,
    });
    // Route the org through the seed helper rather than stamping it directly:
    // an ungated dispatch marked this session unresolved above, and owner
    // recovery is the resolution that has to clear that marker with it.
    await seedSessionOrg(session, owner.orgId);
    await primeTenantCredentialsForTenant({
      orgId: owner.orgId,
      userId: owner.userId,
      credentialScope: sessionModel.modelScope,
    });

    const activeThreadId = session.thread.getId();
    // Threads of one Factory share its resource; the stamp ties this thread to its session.
    if (activeThreadId) {
      await session.thread.setSettingOn({ threadId: activeThreadId, key: 'factorySessionId', value: sessionId });
    }
    const modeId = session.mode.get();
    const persistedModelId = await migratePersistedModelSelection({
      getMetadata: async () =>
        activeThreadId
          ? (((await session.thread.getById({ threadId: activeThreadId }))?.metadata as
              Record<string, unknown> | undefined) ?? {})
          : {},
      modeId,
      set: (key: string, value: unknown) =>
        activeThreadId ? session.thread.setSettingOn({ threadId: activeThreadId, key, value }) : Promise.resolve(),
      threadId: activeThreadId ?? undefined,
    });
    if (persistedModelId) {
      // Subagent models live in session state only, so restore the ones this
      // thread pinned at its first start instead of re-resolving them.
      for (const agentType of SUBAGENT_TYPES) {
        const modelId = await session.thread.getSetting({ key: pinnedSubagentModelKey(agentType) });
        if (typeof modelId === 'string') await applySubagentModel(session, agentType, modelId);
      }
    } else {
      // `hydrateFactorySession` persists the scoped model, a connected provider's
      // provider default, or the SDK mode default as this thread's model of record.
      const selectedModelId =
        (await hydrateFactorySession(session, {
          orgId: owner.orgId,
          modelScope: sessionModel.modelScope,
          ownerUserId: owner.userId,
          defaultModelId: sessionModel.modelId,
        })) ?? session.model.get();

      // Pin subagent models on the thread like the main model so a restart
      // restores the selected scope's choice rather than re-resolving it.
      for (const agentType of SUBAGENT_TYPES) {
        if (!selectedModelId) continue;
        if (await applySubagentModel(session, agentType, selectedModelId)) {
          await session.thread.setSetting({ key: pinnedSubagentModelKey(agentType), value: selectedModelId });
        }
      }
    }
  };
}

const SUBAGENT_TYPES = ['explore', 'plan', 'execute'] as const;
const pinnedSubagentModelKey = (agentType: string) => `slackSubagentModelId_${agentType}`;

/** Best-effort: a subagent model that can't be applied must not fail the message. */
async function applySubagentModel(
  session: Parameters<ChannelSessionStart>[0]['session'],
  agentType: (typeof SUBAGENT_TYPES)[number],
  modelId: string,
): Promise<boolean> {
  try {
    await session.subagents.model.set({ modelId, agentType });
    return true;
  } catch (error) {
    console.warn('[slack] Failed to apply the subagent model', {
      agentType,
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * The internal Mastra thread the framework created for a channel conversation.
 * The handler's `thread.id` is the platform thread id (e.g. `slack:C123:ts`),
 * NOT the internal UUID — the mapping lives in the stored thread's channel
 * metadata.
 */
async function findInternalThread(
  mastra: Mastra | undefined,
  thread: Pick<HandlerThread, 'id' | 'channelId' | 'adapter'>,
) {
  const store = await mastra?.getStorage()?.getStore('memory');
  const { threads } = (await store?.listThreads({
    filter: {
      metadata: {
        channel_platform: thread.adapter.name,
        channel_externalThreadId: thread.id,
        channel_externalChannelId: thread.channelId,
      },
    },
    perPage: 1,
  })) ?? { threads: [] };
  return threads[0] ?? null;
}

type InternalThread = Awaited<ReturnType<typeof findInternalThread>>;

/** How many dead threads one command may retire. Two commands sent at once leave one behind. */
const MAX_RETIRED_THREADS = 5;

/**
 * Take a command's conversation away from a stored thread that has no session row, so the command
 * can start over: a channel has a single command thread, and would refuse commands for good. The
 * thread and its messages stay stored, and no new session gets them. Returns whether it did.
 */
async function retireCommandThread(
  deps: SlackChannelDeps,
  mastra: Mastra | undefined,
  thread: NonNullable<InternalThread>,
  sessions: ReturnType<typeof createSourceControlSessionLookup>,
): Promise<boolean> {
  const { channel_ownerId: owner, factorySessionId: stamped } = thread.metadata ?? {};
  // Another agent sharing this storage; core never runs our commands in its threads.
  if (owner !== undefined && owner !== deps.controllerId) return false;
  // Its session exists but doesn't claim it, for example while it changes visibility.
  if (typeof stamped === 'string' && (await sessions.getBySessionId(stamped))) return false;
  const store = await mastra?.getStorage()?.getStore('memory');
  if (!store) return false;
  // Storage merges metadata, so a key left out would stay. Core takes an empty id as no channel.
  await store.patchThread({ id: thread.id, metadata: { channel_externalThreadId: '' } });
  return true;
}

/**
 * The Factory a run belongs to: none for a chat-only thread, the routed one for
 * a thread the session resolver has yet to create, else the existing session's.
 */
type RunFactory = { kind: 'none' } | { kind: 'new-thread' } | { kind: 'session'; resolve: () => Promise<string> };

type ExistingSessionOwnerContext =
  { status: 'ready'; runFactory: RunFactory } | { status: 'organization-mismatch' } | { status: 'access-denied' };

async function prepareExistingSessionOwnerContext(
  thread: GateThread,
  deps: SlackChannelDeps,
  ctx: ChannelHandlerContext,
  options: {
    expectedOrgId?: string;
    senderUserId?: string;
    requireInternalThread: boolean;
    /** Already looked up by the caller; `null` means it doesn't exist. */
    internalThread?: InternalThread;
    /** How many stored threads without a session row may be retired to get to a usable one. */
    retirable?: number;
  },
): Promise<ExistingSessionOwnerContext> {
  const sourceControls = configuredSourceControls(deps);
  if (sourceControls.length === 0 && !options.requireInternalThread) {
    return { status: 'ready', runFactory: { kind: 'none' } };
  }

  const internalThread =
    options.internalThread !== undefined ? options.internalThread : await findInternalThread(ctx.mastra, thread);
  if (!internalThread) {
    if (options.requireInternalThread) {
      throw new Error(`Could not resolve the internal Slack thread for ${thread.id}.`);
    }
    return { status: 'ready', runFactory: sourceControls.length === 0 ? { kind: 'none' } : { kind: 'new-thread' } };
  }
  if (sourceControls.length === 0 || internalThread.resourceId.startsWith('channel:')) {
    return { status: 'ready', runFactory: { kind: 'none' } };
  }
  const sessions = createSourceControlSessionLookup(sourceControls);
  const memory = await ctx.mastra?.getStorage()?.getStore('memory');
  const resolved = await slackThreadSessionId(
    sessions,
    internalThread,
    async threadId => memory?.getThreadById({ threadId }),
    deps.workItems,
  );
  if (resolved === UNCLAIMED_SESSION) return { status: 'access-denied' };
  const sessionId = resolved ?? internalThread.resourceId;
  let sessionRow = await sessions.getBySessionId(sessionId);
  const { expectedOrgId, senderUserId } = options;
  if (!sessionRow && expectedOrgId && senderUserId) {
    await restoreDmSession(deps, thread, internalThread, { orgId: expectedOrgId, userId: senderUserId });
    sessionRow = await sessions.getBySessionId(sessionId);
  }
  if (
    sessionRow &&
    sessionRow.orgId === options.expectedOrgId &&
    sessionRow.visibility === 'private' &&
    sessionRow.userId !== options.senderUserId
  ) {
    return { status: 'access-denied' };
  }
  if (!expectedOrgId) {
    throw new Error(
      `Could not authorize the owner of Slack Factory session ${sessionId}: the sender's account link has no organization.`,
    );
  }
  const { retirable = 0 } = options;
  if (!sessionRow && retirable > 0 && (await retireCommandThread(deps, ctx.mastra, internalThread, sessions))) {
    // Whatever thread is found next goes through every check above.
    return prepareExistingSessionOwnerContext(thread, deps, ctx, {
      ...options,
      internalThread: undefined,
      retirable: retirable - 1,
    });
  }

  const preparation = await prepareSessionRunContext(
    ctx.requestContext,
    sessionId,
    { sessions },
    { expectedOrgId: options.expectedOrgId },
  );
  if (preparation === 'organization-mismatch') return { status: preparation };
  if (preparation !== 'prepared') {
    const reason =
      preparation === 'session-not-found'
        ? 'no source-control session row exists for it, or its project repository row is missing'
        : 'its source-control session row has no organization';
    throw new Error(`Could not authorize the owner of Slack Factory session ${sessionId}: ${reason}.`);
  }
  const sessionFactoryId = sessionRow?.factoryProjectId;
  if (!sessionFactoryId) return { status: 'ready', runFactory: { kind: 'none' } };
  const resolve = async () => {
    const binding = await threadRunBinding(deps.workItems, {
      orgId: expectedOrgId,
      resourceId: internalThread.resourceId,
      sessionId,
      threadId: internalThread.id,
    });
    return binding?.factoryProjectId ?? sessionFactoryId;
  };
  return { status: 'ready', runFactory: { kind: 'session', resolve } };
}

interface DispatchGate {
  link?: ChannelAccountLink;
  voiceFactories?: VoiceClipFactories;
}

/**
 * Build the "new session" handler for mention / direct-message events. A mention or
 * DM on a not-yet-subscribed thread starts a NEW session; once subscribed, later
 * events are follow-ups and don't re-announce.
 */
/**
 * Run the account-link + factory-routing gates for one inbound message.
 * Returns `null` when the run must not dispatch (a prompt card was posted
 * where possible); otherwise the linked sender, if any, and a lookup of the
 * Factory the run belongs to (see {@link RunFactory}).
 */
async function gateDispatch(
  thread: GateThread,
  message: HandlerMessage,
  deps: SlackChannelDeps,
  ctx: ChannelHandlerContext,
  options: {
    requireInternalThread: boolean;
    internalThread?: InternalThread;
    retirable?: number;
    addressed?: boolean;
    retry?: string;
    /** The alert card whose Slack thread this is; its project routes the run for a same-org sender. */
    alertCard?: AlertThreadCard | null;
  } = {
    requireInternalThread: false,
  },
): Promise<DispatchGate | null> {
  const { accountLinks, projects } = deps;
  const sender = await resolveLinkedSender({
    thread,
    message,
    accountLinks,
    addressed: options.addressed,
    retry: options.retry,
  });
  if (sender.status === 'blocked') return null;
  // Linked senders must also route to a Factory project before a run starts.
  if (sender.status === 'linked' && accountLinks) {
    // Stamp the tenant on the run's request context — the single seam
    // `resolveCredentialStore` reads to load this sender's model credentials.
    // This belongs to the link, not to the routing: a linked sender whose
    // factory routing comes back `ungated` still exits below and dispatches, so
    // stamping only in the routed branch would silently run them on default
    // credentials.
    ctx.requestContext.set('user', { id: sender.link.userId, organizationId: sender.link.orgId });
    const ownerContext = await prepareExistingSessionOwnerContext(thread, deps, ctx, {
      expectedOrgId: sender.link.orgId,
      senderUserId: sender.link.userId,
      requireInternalThread: options.requireInternalThread,
      internalThread: options.internalThread,
      retirable: options.retirable,
    });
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

    // A thread that is a same-org alert's routes to the alert's project, as the resource resolver
    // does, without asking the sender for a default; other threads use the sender's default.
    const alertProject =
      options.alertCard && options.alertCard.orgId === sender.link.orgId && projects
        ? await projects.get({ orgId: sender.link.orgId, id: options.alertCard.factoryProjectId })
        : null;
    const route: FactoryRouteResult = alertProject
      ? { status: 'resolved', factoryProjectId: alertProject.id }
      : await resolveFactoryForLink({ thread, ...sender, accountLinks, projects, retry: options.retry });
    if (route.status === 'blocked') return null;
    if (route.status === 'resolved' && sender.link.orgId) {
      // The model runs with the session owner's credentials, but Factory tools
      // must act as the authenticated Slack sender, not the session owner.
      ctx.requestContext.set(FACTORY_SLACK_SENDER_KEY, { userId: sender.link.userId, orgId: sender.link.orgId });
      ctx.requestContext.set(FACTORY_INTERACTIVE_KEY, true);
    }
    const { runFactory } = ownerContext;
    const factoryId =
      runFactory.kind === 'session'
        ? runFactory.resolve
        : runFactory.kind === 'new-thread' && route.status === 'resolved'
          ? async () => route.factoryProjectId
          : undefined;
    const orgId = sender.link.orgId ?? '';
    const loadFactory = (id: () => Promise<string>) =>
      projects ? async () => (await projects.get({ orgId, id: await id() })) ?? undefined : undefined;
    // The sender's own project stays their home for voice settings, even when an alert routes the run.
    const homeId = alertProject
      ? sender.link.defaultFactoryProjectId
      : route.status === 'resolved'
        ? route.factoryProjectId
        : undefined;
    return {
      link: sender.link,
      voiceFactories: {
        run: factoryId && loadFactory(factoryId),
        home: homeId ? loadFactory(async () => homeId) : undefined,
      },
    };
  }
  return {};
}

function preDispatchErrorDetails(error: unknown): { message: string; cause?: { message: string } } {
  const readMessage = (value: unknown) => {
    const message =
      typeof value === 'string'
        ? value
        : value && typeof value === 'object' && 'message' in value
          ? value.message
          : undefined;
    return typeof message === 'string' && message.length > 0 ? message : undefined;
  };
  try {
    const message = readMessage(error) ?? 'Unknown error';
    const cause = error && typeof error === 'object' && 'cause' in error ? readMessage(error.cause) : undefined;
    return { message, ...(cause ? { cause: { message: cause } } : {}) };
  } catch {
    return { message: 'Error details unavailable' };
  }
}

async function reportPreDispatchError(
  thread: GateThread,
  message: HandlerMessage,
  ctx: ChannelHandlerContext,
  error: unknown,
): Promise<void> {
  try {
    if (error instanceof ChannelSessionRejectedError) return;
  } catch {
    // A thrown proxy can fail even the refusal check; still report the failure.
  }
  const correlation = {
    platform: thread.adapter.name,
    threadId: thread.id,
    messageId: message.id,
    authorId: message.author.userId,
  };
  const logger = typeof ctx.mastra?.getLogger === 'function' ? ctx.mastra.getLogger() : undefined;
  const logError = (line: string) => (logger ? logger.error(line) : console.error(line));
  logError(`[slack] Pre-dispatch failure ${JSON.stringify({ ...correlation, error: preDispatchErrorDetails(error) })}`);
  try {
    // The message id is the lookup key for the diagnostic above.
    await thread.post(`Couldn’t start processing your message. Please try again.\n\`messageId: ${message.id}\``);
  } catch (deliveryError) {
    logError(
      `[slack] Failed to deliver pre-dispatch error reply ${JSON.stringify({ ...correlation, error: preDispatchErrorDetails(deliveryError) })}`,
    );
  }
}

/**
 * What the sender sees while nothing has been posted yet. Core's typing
 * wrapper only sets a status once the agent stream yields its first chunk,
 * and everything before that — credential priming, session rows, the
 * controller start hook, model time-to-first-token — is silent. Pin the same
 * status Factory's `typingStatus` uses for reasoning so the bot visibly
 * "picks up" as soon as the gate passes, and the stream's own status replaces
 * it without a visual change. Slack clears it on the first post; core's typing
 * wrapper clears it when a run's stream ends, even when that stream never
 * set a status of its own (e.g. a text-only run, since hidden reply text maps
 * to no status).
 */
const EARLY_TYPING_STATUS = 'is thinking...';

function acknowledgeReceipt(thread: HandlerThread, deps: SlackChannelDeps): void {
  if (deps.adapterOptions?.typingStatus === false) return;
  // Best-effort like every other status call: a failed status must not
  // keep the run from starting.
  void thread.startTyping(EARLY_TYPING_STATUS).catch(error => {
    console.warn('[slack] early typing status failed', { thread: thread.id, error });
  });
}

async function transcribeBatch(
  thread: HandlerThread,
  message: HandlerMessage,
  deps: SlackChannelDeps,
  ctx: ChannelHandlerContext,
  gate: DispatchGate,
): Promise<boolean> {
  const batch = [...ctx.skipped, message];
  const report = await transcribeVoiceClips(batch, gate.link, deps, gate.voiceFactories);
  if (report.failures.length === 0) return true;
  await thread
    .postEphemeral(message.author, voiceClipFailureCard(report, retryHint(thread)), { fallbackToDM: true })
    .catch((error: unknown) => {
      console.warn('[slack] voice clip failure card failed', { thread: thread.id, messageId: message.id, error });
    });
  if (report.transcribed > 0 || batch.some(m => m.attachments.length > 0 || typedText(m) !== '')) return true;
  if (deps.adapterOptions?.typingStatus !== false) {
    void thread.startTyping('').catch(error => {
      console.warn('[slack] typing status clear failed', { thread: thread.id, error });
    });
  }
  return false;
}

function createNewSessionChatHandler(
  deps: SlackChannelDeps,
): (...args: [...Parameters<ChannelHandler>, alertCard?: AlertThreadCard | null]) => Promise<void> {
  return async (thread, message, defaultHandler, ctx, alertCard) => {
    // Gate on the sender having linked their Slack account to a Mastra tenant.
    // Unlinked → post the Connect card and stop; no session/run is
    // created (which would otherwise be tenant-less and fail credential
    // resolution). This handler is the only gate — core dispatches whatever
    // reaches it — so every slot that can start a run must call it.
    try {
      const gate = await gateDispatch(thread, message, deps, ctx, { requireInternalThread: false, alertCard });
      if (!gate) return;
      // A mention on a not-yet-subscribed thread is a NEW session. The default
      // handler auto-subscribes, so once subscribed this is a follow-up — the
      // thread already carries its link. Factory posts nothing of its own:
      // The session-link processor emits the `Open session ↗` link right
      // after the agent's first reply.
      // A subscribed DM lands here too: its first run may have failed before replying.
      if (!(await thread.isSubscribed()) || (await linkStillOwed(thread, deps, ctx))) {
        markNewChannelThread(ctx.requestContext);
      }
      acknowledgeReceipt(thread, deps);
      if (!(await transcribeBatch(thread, message, deps, ctx, gate))) return;
      if (alertCard) await noteAlertMention(deps, thread, message, alertCard, gate);
    } catch (error) {
      await reportPreDispatchError(thread, message, ctx, error);
      return;
    }
    await defaultHandler(thread, message);
  };
}

/**
 * The alert card whose Slack thread this is. A failed lookup is logged and treated as no alert, so
 * ordinary routing goes on. Either way the run is marked as possibly reading alert content, which
 * keeps the general Slack tools from it (see `SlackIntegration.agentTools`).
 */
async function findAlertThreadCard(
  deps: SlackChannelDeps,
  thread: { teamId: string | undefined; threadId: string },
  ctx?: ChannelHandlerContext,
): Promise<AlertThreadCard | null> {
  if (!deps.alertThreads || !thread.teamId) return null;
  try {
    const card = await deps.alertThreads.find({ teamId: thread.teamId, threadId: thread.threadId });
    if (card) ctx?.requestContext.set(ALERT_THREAD_CONTEXT_KEY, true);
    return card;
  } catch (error) {
    console.warn('[slack] Could not look up whether this thread is an alert; routing it as an ordinary thread:', error);
    // Confines this turn only: a lookup failure doesn't make the thread an alert's for good.
    ctx?.requestContext.set(ALERT_THREAD_CONTEXT_KEY, 'unknown');
    return null;
  }
}

/**
 * A same-org mention in an alert's thread is noted on its card, and a new session starts with the
 * card's context. A failed timeline write is logged; the mention still dispatches with the brief.
 */
async function noteAlertMention(
  deps: SlackChannelDeps,
  thread: HandlerThread,
  message: HandlerMessage,
  card: AlertThreadCard,
  gate: DispatchGate,
): Promise<void> {
  if (!deps.alertThreads || gate.link?.orgId !== card.orgId) return;
  await deps.alertThreads
    .recordMention(card, {
      author: message.author.fullName || message.author.userName || message.author.userId,
      text: typedText(message),
      at: new Date(),
    })
    .catch(error => console.warn(`[slack] Could not note the mention on alert card ${card.id}:`, error));
  if (!(await thread.isSubscribed())) message.text = `${card.preamble}\n\n${message.text}`;
}

export const createHandlers = (deps: SlackChannelDeps): ChannelHandlers => {
  const newSessionChatHandler = createNewSessionChatHandler(deps);

  return {
    onSubscribedMessage: async (thread, message, defaultHandler, ctx) => {
      // `aside` as its own leading word lets humans talk in a subscribed
      // thread without the bot replying. Word boundary so messages that
      // merely start with "aside..." (e.g. "asides can wait") still route.
      if (/^aside\b/i.test(message.text)) return;
      // Looked up once here for the mute check and the access gate below.
      const internalThread = await findInternalThread(ctx.mastra, thread);
      // A muted thread ignores everything that doesn't tag the bot, and the
      // skipped messages never reach the session.
      if (!message.isMention && internalThread?.metadata?.[MUTED_KEY] === 'true') return;
      // An alert's thread routes to the alert's project on every message, not only the first.
      const alertCard = await findAlertThreadCard(deps, { teamId: rawTeamId(message.raw), threadId: thread.id }, ctx);
      // A subscribed follow-up from an unlinked sender must not run either
      // (e.g. the link was removed mid-conversation), and it must still
      // resolve a factory (e.g. the default was cleared or its factory
      // deleted mid-conversation). Mute and unmute pass the same gate, so only
      // someone allowed to prompt this session can change what it listens to.
      const gate = await gateDispatch(thread, message, deps, ctx, {
        requireInternalThread: true,
        internalThread,
        addressed: thread.isDM || !!message.isMention,
        alertCard,
      }).catch(async (error: unknown) => {
        await reportPreDispatchError(thread, message, ctx, error);
        return null;
      });
      if (!gate) return;
      const command = message.isMention ? muteCommand(message) : undefined;
      if (command && internalThread) return setThreadMuted(thread, internalThread, message, ctx, command === 'mute');
      acknowledgeReceipt(thread, deps);
      try {
        // Kept on the session before it runs, so a later web prompt stays confined; a failed
        // write refuses this message rather than leave the session unmarked.
        if (alertCard && internalThread) await markAlertThread(internalThread, ctx);
        if (!(await transcribeBatch(thread, message, deps, ctx, gate))) return;
        // A message that tags the bot is a mention on the alert's timeline, as on the first one.
        if (alertCard && message.isMention) await noteAlertMention(deps, thread, message, alertCard, gate);
      } catch (error) {
        await reportPreDispatchError(thread, message, ctx, error);
        return;
      }
      // The thread is subscribed once its first run starts, even when that run fails before
      // replying (an expired sign-in). Until a reply carries the session link, mark each run as
      // new: the reply tool records the link on the session's thread, so only one reply has it.
      if (linkOwed(deps, internalThread)) markNewChannelThread(ctx.requestContext);
      await defaultHandler(thread, message);
    },
    onMention: async (thread, message, defaultHandler, ctx) => {
      // `@bot mute` in a thread the bot never joined has nothing to mute, and
      // must not start a session about the word "mute".
      if (muteCommand(message)) return;
      const alertCard = await findAlertThreadCard(deps, { teamId: rawTeamId(message.raw), threadId: thread.id }, ctx);
      await newSessionChatHandler(thread, message, defaultHandler, ctx, alertCard);
    },
    onDirectMessage: (thread, message, defaultHandler, ctx) =>
      newSessionChatHandler(thread, message, defaultHandler, ctx),
    // An answer to an approval card resumes the run, so whoever clicks passes the same gate as
    // whoever writes a message, and the run continues as them.
    onAction: async (event, defaultHandler, ctx) => {
      if (deps.accountLinks && event.thread && /^tool_(approve|deny):/.test(event.actionId)) {
        const thread = clickedThread(event.thread as HandlerThread, event.messageId);
        const click = { id: event.messageId, author: event.user, raw: event.raw } as HandlerMessage;
        const allowed = await gateInteraction(thread, click, deps, ctx, {
          opensThread: false,
          retry: 'answer the request again',
        });
        if (!allowed) return;
      }
      await defaultHandler();
    },
    // Core runs a command without the message handlers above, and checks its sender only when it
    // opens a conversation, so without this gate anyone could command one a colleague started.
    onSlashCommand: async (event, defaultHandler, ctx) => {
      if (deps.accountLinks) {
        const thread = commandThread(event);
        const command = {
          id: event.triggerId ?? globalThis.crypto.randomUUID(),
          author: event.user,
          raw: event.raw,
        } as HandlerMessage;
        const allowed = await gateInteraction(thread, command, deps, ctx, {
          opensThread: true,
          retry: 'run the command again',
        });
        if (!allowed) return;
      }
      await defaultHandler();
    },
  };
};

/**
 * The conversation a clicked card belongs to. A card posted at the top level of a conversation
 * reports itself as the thread, so it needs the conversation's id; replies still go to the card.
 */
function clickedThread(thread: HandlerThread, messageId: string): GateThread {
  const topLevel = thread.id.endsWith(`:${messageId}`);
  return {
    adapter: thread.adapter,
    id: topLevel ? thread.id.slice(0, -messageId.length) : thread.id,
    channelId: thread.channelId,
    isDM: thread.isDM,
    mentionUser: userId => thread.mentionUser(userId),
    post: thread.post.bind(thread) as GateThread['post'],
    postEphemeral: (user, message, options) => thread.postEphemeral(user, message, options),
  };
}

/** A command belongs to its channel, which core also uses as the command's thread. */
function commandThread({ adapter, channel }: Parameters<SlashCommandChannelHandler>[0]): GateThread {
  return {
    adapter,
    id: channel.id,
    channelId: channel.id,
    isDM: isDirectMessage({ adapter, id: channel.id, isDM: channel.isDM }),
    mentionUser: userId => channel.mentionUser(userId),
    post: channel.post.bind(channel) as GateThread['post'],
    postEphemeral: (user, message, options) => channel.postEphemeral(user, message, options),
  };
}

/**
 * Gate a click or command, which start or resume a run without a message of their own. Returns
 * whether it may go on. An unlinked sender is prompted privately: nobody else saw what they did.
 */
async function gateInteraction(
  thread: GateThread,
  message: HandlerMessage,
  deps: SlackChannelDeps,
  ctx: ChannelHandlerContext,
  options: {
    /** Whether it may open a conversation, or needs a stored one. */
    opensThread: boolean;
    retry: string;
  },
): Promise<boolean> {
  const { opensThread, retry } = options;
  try {
    const internalThread = await findInternalThread(ctx.mastra, thread);
    // Nothing to resume, and no session to check the sender against.
    if (!internalThread && !opensThread) return false;
    const alertCard = await findAlertThreadCard(deps, { teamId: rawTeamId(message.raw), threadId: thread.id }, ctx);
    const gate = await gateDispatch(thread, message, deps, ctx, {
      requireInternalThread: !opensThread,
      internalThread,
      retirable: opensThread ? MAX_RETIRED_THREADS : 0,
      addressed: false,
      retry,
      alertCard,
    });
    return gate !== null;
  } catch (error) {
    await reportPreDispatchError(thread, message, ctx, error);
    return false;
  }
}

/** Thread metadata key; one Factory runs one Slack app, so this is per bot. */
const MUTED_KEY = 'factory_muted';

/**
 * Only the reply tool records the posted link on the session's thread; with reply text shown,
 * the link rides on streamed text that keeps no record, so a follow-up would link every reply.
 */
function repliesCarryLink(deps: SlackChannelDeps): boolean {
  return !!deps.adapterOptions?.replyMode && deps.adapterOptions.textDisplay !== 'show';
}

/** Whether no reply has claimed the session link in this session's thread yet. */
function linkOwed(deps: SlackChannelDeps, internalThread: InternalThread | null | undefined): boolean {
  return repliesCarryLink(deps) && !channelThreadLinkClaimed(internalThread?.metadata);
}

async function linkStillOwed(
  thread: HandlerThread,
  deps: SlackChannelDeps,
  ctx: ChannelHandlerContext,
): Promise<boolean> {
  return repliesCarryLink(deps) && !channelThreadLinkClaimed((await findInternalThread(ctx.mastra, thread))?.metadata);
}

/**
 * What the sender typed, with the mentions taken out. Reads Slack's raw text,
 * where a mention is still `<@U…>`: the normalized `message.text` spells it as
 * the bot's display name, which can hold spaces and punctuation
 * (`@Mastra Factory(Caleb)`), and carries any clip transcript.
 */
function typedText(message: HandlerMessage): string {
  const raw = message.raw as { text?: unknown } | undefined;
  const text = typeof raw?.text === 'string' ? raw.text : message.text;
  return text
    .replace(/<@[^>]+>|<!(?:here|channel|everyone|subteam\^)[^>]*>/g, ' ')
    .replace(/(?<!\w)@[\w.-]+/g, ' ')
    .trim();
}

/** `mute` or `unmute` when that word is all the sender typed. */
function muteCommand(message: HandlerMessage): 'mute' | 'unmute' | undefined {
  const rest = typedText(message)
    .replace(/[.!]+$/, '')
    .toLowerCase();
  return rest === 'mute' || rest === 'unmute' ? rest : undefined;
}

/**
 * Stored on the Mastra thread next to `channel_subscribed`, so a mute holds
 * across deploys and replicas. Callers run the sender's link and session
 * access gate first. A reaction confirms it without posting.
 */
/** Marks a memory thread as an alert's, the setting `SlackIntegration.agentTools` reads on later turns. */
async function markAlertThread(internal: NonNullable<InternalThread>, ctx: ChannelHandlerContext): Promise<void> {
  if (internal.metadata?.[ALERT_THREAD_SETTING] === 'true') return;
  const store = await ctx.mastra?.getStorage()?.getStore('memory');
  if (!store) throw new Error('Could not mark this alert thread: memory storage is unavailable.');
  await store.patchThread({ id: internal.id, metadata: { ...internal.metadata, [ALERT_THREAD_SETTING]: 'true' } });
}

async function setThreadMuted(
  thread: HandlerThread,
  internal: NonNullable<InternalThread>,
  message: HandlerMessage,
  ctx: ChannelHandlerContext,
  muted: boolean,
): Promise<void> {
  const store = await ctx.mastra?.getStorage()?.getStore('memory');
  if (!store) return;
  await store.patchThread({ id: internal.id, metadata: { ...internal.metadata, [MUTED_KEY]: String(muted) } });
  try {
    await thread.adapter.addReaction(thread.id, message.id, muted ? 'mute' : 'loud_sound');
  } catch (error) {
    console.warn('[slack] mute reaction failed', { thread: thread.id, error });
  }
}

/** Slack app credentials, passed in explicitly rather than read from env here. */
interface SlackCredentials {
  mode?: 'webhook' | 'socket';
  clientId?: string;
  clientSecret?: string;
  signingSecret?: string;
  appToken?: string;
  botToken?: string;
}

/** Turned-away messages older than this are not run on connect. */
export const REPLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Run the message a Connect card turned away, now that its sender connected.
 * The message is re-read from Slack, and runs only when its author is the
 * account that just connected and it is recent, so the unsigned reference in
 * the card's link can't run anyone else's message. Deduplication is off:
 * the SDK already saw this message id when it first arrived.
 */
export async function replayTurnedAwayMention({
  chat,
  key,
  replay,
}: {
  chat: Chat;
  key: ChannelAccountLinkKey;
  replay: SlackReplayRef;
}): Promise<boolean> {
  const adapter = chat.getAdapter(key.platform);
  const message = adapter?.fetchMessage ? await adapter.fetchMessage(replay.threadId, replay.messageId) : null;
  if (!adapter || !message) return false;
  if (message.author.userId !== key.externalUserId) return false;
  const teamId = slackTeamId(message);
  if (teamId && teamId !== key.externalTeamId) return false;
  if (Date.now() - message.metadata.dateSent.getTime() > REPLAY_MAX_AGE_MS) return false;
  await chat.processMessage(adapter, replay.threadId, message, { deduplicate: false });
  return true;
}

export function createSlackChannelsConfig(deps: SlackChannelDeps & { slack: SlackCredentials }): FactoryChannelsConfig {
  // Per HTTP attempt, not per call: the WebClient's own retry policy still
  // waits out a 429. Without it a dead socket hangs a post forever.
  const adapter = createSlackAdapter({ ...deps.slack, webClientOptions: { timeout: SLACK_REQUEST_TIMEOUT_MS } });
  const formatError: SlackAdapterChannelConfig['formatError'] = deps.adapterOptions?.formatError ?? slackRunErrorCard;
  const slack =
    deps.adapterOptions?.streaming === false
      ? { adapter, ...deps.adapterOptions, formatError }
      : { adapter, ...deps.adapterOptions, formatError, streaming: deps.adapterOptions?.streaming ?? true };

  const startedSessions: SlackStartedSessions = new WeakMap();
  return {
    adapters: { slack },
    handlers: createHandlers(deps),
    // New linked+repo-backed threads belong to the Factory and are named after
    // the Factory session they start, which makes the controller session repo-backed.
    resolveResourceId: createChannelResourceIdResolver(deps, startedSessions),
    resolveThreadId: createChannelThreadIdResolver(startedSessions),
    resolveSession: createChannelSessionResolver(deps),
    // Those sessions are created by the channel machinery, not the web kickoff,
    // so this is where they pick up the factory's configuration.
    onSessionStart: createChannelSessionStartHook(deps),
  };
}
