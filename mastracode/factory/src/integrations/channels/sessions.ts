import { migratePersistedModelSelection } from '@mastra/core/agent-controller';
import { ChannelSessionRejectedError } from '@mastra/core/channels';
import type {
  ChannelSessionResolve,
  ChannelSessionStart,
  ResolveResourceId,
  ResolveThreadId,
} from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';

import { primeTenantCredentialsForTenant } from '../../routes/tenant-credentials.js';
import {
  createSourceControlSessionLookup,
  FactorySourceControlConflictError,
  hydrateFactorySession,
  resolveFactorySessionModel,
  resolveFactorySourceControl,
  resolvePrimaryEnvironmentRepository,
} from '../../session/factory-session.js';
import { readRequestContextOrgId, seedSessionOrg } from '../../session/org-seed.js';
import { isRunBound, memoryResourceOf, sessionStampCounts, threadRunBinding } from '../../session/session-threads.js';
import type { SessionRunBindings } from '../../session/session-threads.js';
import type { SourceControlStorageHandle } from '../../storage/domains/source-control/base.js';
import type { IntegrationContext } from '../base.js';

import type { ChannelPlatform, GateThread, StoredThread } from './platform.js';

/** Shared by every platform. `rules/public-failure-reason.ts` reads this class name, so it stays. */
class SlackSessionStartError extends Error {}

/**
 * The source-control partitions a channel can start repo-backed sessions in; the one linked to a
 * Factory project is chosen per thread. Empty means chat-only sessions.
 */
export function configuredSourceControls({ storage }: IntegrationContext): readonly SourceControlStorageHandle[] {
  return storage.sourceControls ?? (storage.sourceControlOwner ? [storage.sourceControlOwner] : []);
}

/**
 * The internal Mastra thread the framework created for a channel conversation.
 * The handler's `thread.id` is the platform thread id (e.g. `slack:C123:ts`),
 * NOT the internal UUID — the mapping lives in the stored thread's channel
 * metadata.
 */
export async function findStoredThread(
  mastra: Mastra | undefined,
  thread: Pick<GateThread, 'id' | 'channelId' | 'adapter'>,
): Promise<StoredThread | null> {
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

/** How many dead threads one command may retire. Two commands sent at once leave one behind. */
export const MAX_RETIRED_THREADS = 5;

/**
 * Take a command's conversation away from a stored thread that has no session row, so the command
 * can start over: a channel has a single command thread, and would refuse commands for good. The
 * thread and its messages stay stored, and no new session gets them. Returns whether it did.
 */
export async function retireCommandThread(
  { controller }: Pick<IntegrationContext, 'controller'>,
  mastra: Mastra | undefined,
  thread: StoredThread,
  sessions: ReturnType<typeof createSourceControlSessionLookup>,
): Promise<boolean> {
  const { channel_ownerId: owner, factorySessionId: stamped } = thread.metadata ?? {};
  // Another agent sharing this storage; core never runs our commands in its threads.
  if (owner !== undefined && owner !== controller?.id) return false;
  // Its session exists but doesn't claim it, for example while it changes visibility.
  if (typeof stamped === 'string' && (await sessions.getBySessionId(stamped))) return false;
  const store = await mastra?.getStorage()?.getStore('memory');
  if (!store) return false;
  // Storage merges metadata, so a key left out would stay. Core takes an empty id as no channel.
  await store.patchThread({ id: thread.id, metadata: { channel_externalThreadId: '' } });
  return true;
}

/**
 * Deterministic per-thread branch name: `{platform id}/{last thread id segment}`
 * with characters outside the sandbox git-ref allow-list (`[A-Za-z0-9_./-]`,
 * and `.` for readability) mapped to `-`. On Slack, `thread.id` is
 * `slack:{channel}:{threadTs}`, so the branch is `slack/{threadTs}`.
 *
 * Top-level Slack conversations leave the threadTs empty, and a bare `slack/`
 * is not a valid git ref. Fall back to the last non-empty segment (the channel
 * id): one deterministic branch per top-level conversation.
 *
 * Core keeps a channel's slash commands in a thread of their own, whose id is the bare channel id.
 * They get a branch of their own too: sharing the top-level conversation's would give two threads
 * one session, and the second thread would be stored without any.
 */
function threadBranch(platform: Pick<ChannelPlatform, 'id'>, thread: Pick<GateThread, 'id' | 'channelId'>): string {
  const segments = thread.id.split(':');
  const tail = segments.findLast(segment => segment.length > 0) ?? thread.id;
  const command = thread.id === thread.channelId ? 'command-' : '';
  return `${platform.id}/${command}${tail.replace(/[^A-Za-z0-9_/-]/g, '-')}`;
}

/** The SDK leaves `isDM` unset on a slash command's channel, so the adapter decides. */
export function isDirectMessage(thread: Pick<GateThread, 'id' | 'adapter' | 'isDM'>): boolean {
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
export async function restoreDmSession(
  ctx: IntegrationContext,
  platform: Pick<ChannelPlatform, 'id'>,
  thread: GateThread,
  stored: StoredThread,
  sender: { orgId: string; userId: string },
): Promise<void> {
  const { projects } = ctx.storage;
  if (!projects || !isDirectMessage(thread) || stored.resourceId !== sender.userId) return;
  const branch = threadBranch(platform, thread);
  for (const { id: factoryProjectId } of await projects.list({ orgId: sender.orgId })) {
    for (const { sessions } of configuredSourceControls(ctx)) {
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
 * Session ids of repo-backed channel threads, keyed by the message that started
 * them. The resourceId resolver records the session it found or created; the
 * thread-id resolver, which core runs next for the same message, names the new
 * thread after it.
 */
export type StartedSessions = WeakMap<object, string>;

/**
 * Resolve the resourceId for a NEW channel thread. A linked sender whose
 * factory has a repository gets a Factory session. A channel thread belongs to
 * the Factory: its resourceId is the Factory id, so the thread shares the
 * Factory's memory. A DM is private to the sender, so it runs under the
 * sender's user id and shares memory with their own sessions. The session id
 * is recorded in `startedSessions` for the thread-id resolver. The controller
 * session then materializes the repo sandbox via the factory's dynamic
 * workspace (clone + PAT), the session shows up in the web Sessions list, and
 * View Session deep-links land on the normal workspace route.
 *
 * A gated deployment refuses a thread it cannot place, rather than falling back
 * to a chat-only session: a repo-backed thread is the whole point of the
 * integration, and answering in a chat-only one would run the sender's request
 * in no project, on the SDK's built-in defaults. A linked sender whose project
 * cannot start a session gets an actionable error in the thread; the dispatch gate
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
  ctx: IntegrationContext,
  channel: Pick<ChannelPlatform, 'id' | 'name' | 'accountScope' | 'projectForThread'>,
  startedSessions: StartedSessions,
): ResolveResourceId {
  const { channelIdentity: accountLinks, projects } = ctx.storage;
  const sourceControls = configuredSourceControls(ctx);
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

    const externalTeamId = channel.accountScope(message.raw);
    if (!externalTeamId) {
      throw new ChannelSessionRejectedError(
        `No ${channel.name} workspace id on the message — the sender cannot be identified`,
      );
    }
    try {
      const link = await accountLinks.getAccountLink({
        platform,
        externalTeamId,
        externalUserId: message.author.userId,
      });
      if (!link) {
        throw new ChannelSessionRejectedError(
          `${channel.name} sender ${message.author.userId} is not linked to a Factory account`,
        );
      }

      // Same chain as `resolveFactoryForLink`, minus prompts/stamping: the
      // dispatch gate has already run (and stamped a lone factory) by the
      // time a new thread is created, so this is a read-only re-resolve.
      const orgId = link.orgId ?? '';
      let factoryProjectId: string | undefined;
      const threadProject = await channel.projectForThread?.({ accountScope: externalTeamId, threadId: thread.id });
      if (threadProject && threadProject.orgId === orgId) {
        factoryProjectId = threadProject.factoryProjectId;
      } else if (link.defaultFactoryProjectId && (await projects.get({ orgId, id: link.defaultFactoryProjectId }))) {
        factoryProjectId = link.defaultFactoryProjectId;
      } else if (orgId) {
        const factories = await projects.list({ orgId });
        if (factories.length === 1) factoryProjectId = factories[0]!.id;
      }
      if (!factoryProjectId) {
        throw new ChannelSessionRejectedError(
          `Linked ${channel.name} sender ${message.author.userId} has no Factory project`,
        );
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
      let branch = threadBranch(channel, thread);
      const memoryResourceId = isDM ? link.userId : factoryProjectId;
      // Attributed to the sender, not to whoever connected the repository:
      // unlike an autonomous rule run, a channel thread has a real interactive user.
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
      console.error(`[${channel.id}] failed to start repo-backed session for thread`, thread.id, error);
      throw new SlackSessionStartError('Could not start a session right now. Please try again later.', {
        cause: error,
      });
    }
  };
}

/**
 * Thread id for a NEW channel thread. Repo-backed threads take the
 * session id AS their thread id, matching the web convention
 * (FactoryStartCoordinator seeds threads with threadId = sessionId) so
 * `/workspaces/{sessionId}/threads/{sessionId}` resolves channel-created
 * sessions exactly like web-created ones — no `?sessionId=` override needed.
 * Chat-only threads keep the default random id: their `channel:...`
 * resourceId is a memory key, not a unique thread id.
 */
export function createChannelThreadIdResolver(startedSessions: StartedSessions): ResolveThreadId {
  return ({ message, defaultThreadId }) => startedSessions.get(message) ?? defaultThreadId;
}

/** The thread is named after a session that doesn't claim it, so nobody may run it. */
export const UNCLAIMED_SESSION = Symbol('unclaimed-session');

/**
 * The Factory session a repo-backed channel thread belongs to. A thread under
 * the Factory resource is stamped with its session id (the startup migration
 * stamps threads it moved there). An unmigrated thread runs under its session
 * id as its resource, and a newer thread is named after its session. A stamp
 * or thread id only counts under that session's memory resource; a thread
 * named after a session it can't claim is refused. With no session row for
 * either, the thread is addressed by its own id and fails authorization like
 * any session without a row.
 */
export async function channelThreadSessionId(
  sessions: ReturnType<typeof createSourceControlSessionLookup>,
  thread: StoredThread,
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
export function createChannelSessionResolver(
  ctx: IntegrationContext,
  platform: Pick<ChannelPlatform, 'name'>,
): ChannelSessionResolve {
  const sourceControlSessions = createSourceControlSessionLookup(configuredSourceControls(ctx));
  return async ({ controller, thread, requestContext }) => {
    // A session-bound channel thread is addressed by its Factory session id and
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
    const resolved = await channelThreadSessionId(
      sourceControlSessions,
      stored,
      threadId => controller.queryThreadById({ threadId }),
      ctx.runtime?.workItems,
    );
    if (resolved === UNCLAIMED_SESSION) {
      throw new Error(`${platform.name} thread ${thread.id} is named after a Factory session it doesn't belong to.`);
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
      // Bind the channel-created thread itself. Without it the session
      // auto-selects (or creates) another thread and is switched onto this one later.
      threadId: thread.id,
      requestContext,
      ...(session?.factoryProjectId ? { tags: { factoryProjectId: session.factoryProjectId } } : {}),
    });
  };
}

/**
 * Apply the factory's configuration to a channel-created session the first time
 * its thread reaches the controller.
 *
 * Without this, a channel uses the SDK's built-in mode default, which may be for
 * a provider the factory hasn't connected. Web kickoff already applies the
 * factory default; this does the same for channels.
 *
 * Only repo-backed threads are configured. Their controller session has the
 * Factory session's id, which the source-control rows turn back into a project.
 * The resourceId can't: it is the Factory's or a user's, shared by many
 * sessions. A chat-only `channel:...` thread has no such row to read.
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
export function createChannelSessionStartHook(
  ctx: IntegrationContext,
  platform: Pick<ChannelPlatform, 'id'>,
): ChannelSessionStart {
  const { projects, modelDefaults } = ctx.storage;
  const sourceControlSessions = createSourceControlSessionLookup(configuredSourceControls(ctx));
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
    const binding = await threadRunBinding(ctx.runtime?.workItems, {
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

    // Repo-backed channel sessions use the source-control row's durable owner,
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
        if (typeof modelId === 'string') await applySubagentModel(platform, session, agentType, modelId);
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
        if (await applySubagentModel(platform, session, agentType, selectedModelId)) {
          await session.thread.setSetting({ key: pinnedSubagentModelKey(agentType), value: selectedModelId });
        }
      }
    }
  };
}

const SUBAGENT_TYPES = ['explore', 'plan', 'execute'] as const;
/** Named after the first platform; stored on threads, so it stays. */
const pinnedSubagentModelKey = (agentType: string) => `slackSubagentModelId_${agentType}`;

/** Best-effort: a subagent model that can't be applied must not fail the message. */
async function applySubagentModel(
  platform: Pick<ChannelPlatform, 'id'>,
  session: Parameters<ChannelSessionStart>[0]['session'],
  agentType: (typeof SUBAGENT_TYPES)[number],
  modelId: string,
): Promise<boolean> {
  try {
    await session.subagents.model.set({ modelId, agentType });
    return true;
  } catch (error) {
    console.warn(`[${platform.id}] Failed to apply the subagent model`, {
      agentType,
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
