import { randomUUID } from 'node:crypto';

import { SLACK_SESSION_BRANCH_PREFIX, USER_SESSION_BRANCH_PREFIX } from '@internal/factory-contract';
import type { MountedMastraCode } from '@mastra/code-sdk';
import { resolveModel } from '@mastra/code-sdk/agents/model';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import { createSignal } from '@mastra/core/signals';
import { UniqueViolationError } from '@mastra/core/storage';
import type { Context } from 'hono';

import { z } from 'zod';
import { operationRoute, requestCaller } from '../api/http.js';
import { defineOperation, json, OperationError } from '../api/operation.js';
import type { FactoryOperation, OperationContext, OperationInput } from '../api/operation.js';
import { RebaseFailed, RebasePendingError } from '../capabilities/version-control.js';
import type { PullRequest, VersionControl } from '../capabilities/version-control.js';
import { reclaimDeletedSessionSandbox } from '../integrations/github/sandbox-release.js';
import { syncSessionBranchToRemote } from '../integrations/github/sandbox.js';
import { isValidGitRef } from '../sandbox/git-ref.js';
import type { ExecutableSandbox } from '../sandbox/materialization.js';
import { isSandboxGoneError } from '../sandbox/session-retirement.js';
import type { SessionRetirementCoordinator } from '../sandbox/session-retirement.js';
import { resolveSessionWorkdir } from '../sandbox/session-sandbox.js';
import { acquireCheckoutHold, isCheckoutHeld } from '../session/checkout-hold.js';
import { seedSessionOrg } from '../session/org-seed.js';
import {
  isRunBound,
  sessionMemoryResourceId,
  listFactorySessionThreads,
  sessionThreadsToMove,
  userSessionResourceFor,
} from '../session/session-threads.js';
import { normalizeSessionTitle } from '../session/session-title.js';
import { SESSION_OWNER_SIGNAL_TAG } from '../session-owner-signal.js';
import type { AuditRecorder } from '../storage/domains/audit/domain.js';
import type { MemorySettingsStorage } from '../storage/domains/memory-settings/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type {
  PendingSessionRebase,
  ProjectRepository,
  SourceControlSession,
  SourceControlStorageHandle,
} from '../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { answerParkedCall } from '../tools/approval-tools.js';
import { FACTORY_ROUTE_CONTRACTS } from './contracts.js';
import { createSessionOwnerProfileResolver, withOwnerProfile } from './project-sessions.js';
import type {
  ProjectSessionsReader,
  SessionOwnerProfileResolver,
  SessionOwnerUserProvider,
} from './project-sessions.js';
import { loose } from './route.js';
import type { RouteAuth } from './route.js';
import { canReadSessionResource, canSwitchSessionModel, canViewSourceControlSession } from './session-access.js';

type RouteContext = Context;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface SourceControlSessionRoutesOptions {
  auth: RouteAuth;
  sourceControls: readonly SourceControlStorageHandle[];
  /** Each source-control integration's provider API, by integration id; enables change-request actions. */
  versionControls?: ReadonlyMap<string, VersionControl>;
  projects: Pick<FactoryProjectsStorage, 'get'>;
  users?: SessionOwnerUserProvider;
  projectSessions: ProjectSessionsReader;
  controller?: MountedMastraCode['controller'];
  audit?: AuditRecorder;
  memorySettings: Pick<MemorySettingsStorage, 'get'>;
  sessionRetirement?: SessionRetirementCoordinator;
  /**
   * Whether other Factory processes can run this deployment's sessions. The hold that keeps an
   * agent off a checkout being rebased lives in one process, so rebasing is off when this is set.
   */
  crossProcess?: boolean;
  /** Whether the host sandbox can recreate a session's sandbox (false for local). */
  sandboxRecreateSupported?: boolean;
  /** Whether the sandbox provider can reboot a session's sandbox in place. */
  sandboxRestartSupported?: boolean;
  /** How long recreate waits for an aborted run to settle before destroying. */
  abortSettleTimeoutMs?: number;
  workItems?: Pick<WorkItemsStorage, 'clearSessionReferences' | 'hasRunBindingForSession'> &
    Partial<Pick<WorkItemsStorage, 'listWorkItemSubscribers' | 'findActiveRunBindingForSession' | 'get'>>;
  /** Moves a thread, with everything keyed by its resource, when a session's visibility changes. */
  moveThread?: (input: { threadId: string; resourceId: string }) => Promise<unknown>;
  /** Stores a title a person typed on a thread, pinned so automatic naming leaves it alone. */
  renameThread?: (input: { threadId: string; title: string }) => Promise<unknown>;
}

const ABORT_SETTLE_TIMEOUT_MS = 5_000;
const ABORT_SETTLE_POLL_MS = 50;

type SessionManagePermission = 'allowed' | 'forbidden' | 'not-found';

/**
 * Who may manage a session's sandbox: its owner, or an org admin. Private
 * sessions stay owner-only and look missing to everyone else, matching the
 * session GET. The admin check is a provider call, so owners skip it.
 */
async function sessionManagePermission(
  ctx: Pick<OperationContext, 'isAdmin'>,
  tenant: { orgId: string; userId: string },
  session: SourceControlSession,
): Promise<SessionManagePermission> {
  if (session.orgId !== tenant.orgId) return 'not-found';
  const isOwner = session.userId === tenant.userId;
  if (session.visibility === 'private' && !isOwner) return 'not-found';
  if (isOwner) return 'allowed';
  return (await ctx.isAdmin(session.orgId)) ? 'allowed' : 'forbidden';
}

/** Whether the viewer asked for the card's work: they filed it, or a session of theirs follows it. */
async function followsCard(
  options: SourceControlSessionRoutesOptions,
  workItemId: string | undefined,
  tenant: { orgId: string; userId: string },
): Promise<boolean> {
  const workItems = options.workItems;
  if (!workItemId || !workItems?.get || !workItems.listWorkItemSubscribers) return false;
  const item = await workItems.get({ orgId: tenant.orgId, id: workItemId });
  if (!item) return false;
  if (item.createdBy === tenant.userId) return true;
  // A follow belongs to its session, and a session can change hands: ask who owns it now.
  const followers = await workItems.listWorkItemSubscribers({ orgId: tenant.orgId, workItemId });
  for (const sessionId of new Set(followers.map(follower => follower.sessionId))) {
    const following = (await resolveSession(options.sourceControls, sessionId))?.session;
    if (following?.orgId === tenant.orgId && following.userId === tenant.userId) return true;
  }
  return false;
}

function canRecreateSandbox(options: SourceControlSessionRoutesOptions): boolean {
  return Boolean(options.sessionRetirement) && options.sandboxRecreateSupported === true;
}

/** Whether the session's code host can rebase a change request server-side, and a sandbox is reachable to follow it. */
function canRebaseChangeRequest(
  options: SourceControlSessionRoutesOptions,
  sourceControl: SourceControlStorageHandle,
): boolean {
  return Boolean(
    !options.crossProcess &&
    options.controller &&
    options.versionControls?.get(sourceControl.integrationId)?.rebasePullRequest,
  );
}

function canRestartSandbox(options: SourceControlSessionRoutesOptions): boolean {
  return canRecreateSandbox(options) && options.sandboxRestartSupported === true;
}

/** Why a session the viewer could otherwise take keeps its owner, so the UI can say so. */
type OwnershipLock = 'slack-thread' | 'side-session' | 'card';

type SessionCapabilities = {
  recreateSandbox: boolean;
  restartSandbox: boolean;
  takeOwnership: boolean;
  switchModel: boolean;
  /** The viewer may rebase the change request this session opened on its code host. */
  rebaseChangeRequest?: true;
  ownershipLock?: OwnershipLock;
};

function withCapabilities<T extends object>(session: T, capabilities: SessionCapabilities) {
  return { ...session, capabilities };
}

type OwnershipRefusal = { status: 409 | 503; error: string; lock?: OwnershipLock };

async function ownershipRefusal(
  session: SourceControlSession,
  options: SourceControlSessionRoutesOptions,
): Promise<OwnershipRefusal | null> {
  // Shared threads live on the Factory's memory resource, which an owner change keeps; without one they sit on the owner's.
  if (!session.factoryProjectId) {
    return { status: 409, error: "This session isn't linked to a Factory, so it can't change owner." };
  }
  if (!options.workItems) {
    return {
      status: 503,
      error: "Session ownership can't change yet: Factory storage is still starting up. Try again in a moment.",
    };
  }
  const lock = await ownershipLock(session, options.workItems);
  return lock ? { status: 409, error: 'Only user sessions can change owner', lock } : null;
}

/**
 * Slack finds a thread's session by its sender, a side session acts for the session that
 * started it, and a Factory run's session follows its work item.
 */
async function ownershipLock(
  session: SourceControlSession,
  workItems: NonNullable<SourceControlSessionRoutesOptions['workItems']>,
): Promise<OwnershipLock | undefined> {
  if (session.branch.startsWith(SLACK_SESSION_BRANCH_PREFIX)) return 'slack-thread';
  if (session.originSessionId) return 'side-session';
  if (await isRunBound(session, workItems)) return 'card';
  return undefined;
}

/** Marks the takeover in every thread of the session: the transcript draws it as a divider and the model reads it as context. */
async function markOwnerChange(
  options: SourceControlSessionRoutesOptions,
  session: SourceControlSession,
  newOwner: { id: string; name?: string },
) {
  const { controller } = options;
  const memory = await controller?.getMastra()?.getStorage()?.getStore('memory');
  if (!controller || !memory) return;
  const threads = await listFactorySessionThreads(controller, session, options.workItems);
  if (threads.length === 0) return;
  const contents = `${newOwner.name ?? 'A teammate'} took ownership`;
  await memory.saveMessages({
    messages: threads.map(thread =>
      createSignal({ type: 'reactive', tagName: SESSION_OWNER_SIGNAL_TAG, contents, author: newOwner }).toDBMessage({
        threadId: thread.id,
        resourceId: thread.resourceId,
      }),
    ),
  });
}

/** Abort the session's active run and wait (bounded) for it to stop. Returns whether a run was aborted. */
async function abortActiveRun(
  controller: MountedMastraCode['controller'] | undefined,
  sessionId: string,
  settleTimeoutMs: number,
): Promise<boolean> {
  if (!controller) return false;
  try {
    const live = await controller.getSession(sessionId);
    if (!live?.stream.isActive()) return false;
    live.abort();
    const deadline = Date.now() + settleTimeoutMs;
    while (live.stream.isActive() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, ABORT_SETTLE_POLL_MS));
    }
    if (live.stream.isActive()) {
      console.warn('[Factory Sessions] Aborted run did not settle in time', { sessionId });
    }
    return true;
  } catch (error) {
    console.warn('[Factory Sessions] Failed to abort the active run', { sessionId, error });
    return false;
  }
}

interface ResolvedProjectRepository {
  sourceControl: SourceControlStorageHandle;
  project: ProjectRepository;
  factoryProjectId: string;
  defaultBranch: string;
}

/** The session a route addresses; the router always fills it in. */
const sessionIdOf = (input: OperationInput) => input.param('sessionId') ?? '';

/** The signed-in caller and their organization, which every session route needs. */
function orgTenant(tenant: OperationContext['tenant']): { orgId: string; userId: string } {
  if (!tenant) throw new OperationError(401, { error: 'unauthorized', reason: 'auth_required' });
  if (!tenant.orgId) {
    throw new OperationError(403, {
      error: 'organization_required',
      message: 'Source-control sessions require an organization.',
    });
  }
  return { orgId: tenant.orgId, userId: tenant.userId };
}

async function resolveOrgTenant(
  c: RouteContext,
  auth: RouteAuth,
): Promise<
  { tenant: { orgId: string; userId: string }; isAdmin: OperationContext['isAdmin'] } | { response: Response }
> {
  const caller = await requestCaller(c, auth);
  try {
    return { tenant: orgTenant(caller.tenant), isAdmin: caller.isAdmin };
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return { response: c.json(error.body as object, error.status as never) };
  }
}

async function resolveProjectRepository(
  sourceControls: readonly SourceControlStorageHandle[],
  orgId: string,
  projectRepositoryId: string,
): Promise<ResolvedProjectRepository | null> {
  const matches = (
    await Promise.all(
      sourceControls.map(async sourceControl => {
        const project = await sourceControl.projectRepositories.get({ orgId, id: projectRepositoryId });
        if (!project) return null;
        const repository = await sourceControl.repositories.get({ orgId, id: project.repositoryId });
        if (!repository) return null;
        const connection = await sourceControl.connections.get({ orgId, id: project.connectionId });
        if (!connection) return null;
        return {
          sourceControl,
          project,
          factoryProjectId: connection.factoryProjectId,
          defaultBranch: project.branch ?? repository.defaultBranch,
        };
      }),
    )
  ).filter((match): match is ResolvedProjectRepository => match !== null);
  if (matches.length > 1) {
    throw new Error('Factory project repository exists in multiple source-control providers.');
  }
  return matches[0] ?? null;
}

async function resolveSession(
  sourceControls: readonly SourceControlStorageHandle[],
  sessionId: string,
): Promise<{ sourceControl: SourceControlStorageHandle; session: SourceControlSession } | null> {
  const matches = (
    await Promise.all(
      sourceControls.map(async sourceControl => ({
        sourceControl,
        session: await sourceControl.sessions.getBySessionId(sessionId),
      })),
    )
  ).filter(
    (match): match is { sourceControl: SourceControlStorageHandle; session: SourceControlSession } =>
      match.session !== null,
  );
  if (matches.length > 1) throw new Error('Factory session exists in multiple source-control providers.');
  return matches[0] ?? null;
}

async function resolveReadableSession(
  options: SourceControlSessionRoutesOptions,
  sessionId: string,
  viewer: { orgId: string; userId: string },
) {
  const match = await resolveSession(options.sourceControls, sessionId);
  if (!match || !canViewSourceControlSession(match.session, viewer)) return null;
  const resourceId = await sessionMemoryResourceId(options.controller, match.session, options.workItems);
  if (!canReadSessionResource(match.session, resourceId, viewer)) return null;
  return { ...match, resourceId };
}

/**
 * Start the live conversation for a user session on its own thread (thread id === session id), under the resource
 * its visibility gives it. Agent-controller
 * routes only act on started sessions, so the first prompt the page sends right after creation always lands on the
 * thread the page reads, with the org and Factory address already in state. Get-or-create, so retried or repeated
 * creates are safe.
 */
async function startUserSessionConversation(
  controller: SourceControlSessionRoutesOptions['controller'],
  session: SourceControlSession,
  // Its owner's resource while private, its Factory's when created shared (a run from a board card).
  resourceId: string = userSessionResourceFor(session, session.visibility === 'org' ? 'org' : 'private'),
) {
  if (!controller) return undefined;
  const requestContext = new RequestContext();
  requestContext.set('user', { workosId: session.userId, organizationId: session.orgId });
  const live = await controller.createSession({
    id: session.sessionId,
    resourceId,
    threadId: session.sessionId,
    ownerId: session.userId,
    requestContext,
  });
  await seedSessionOrg(live, session.orgId);
  // Server-side gates (the transition tool, factory-phase processor) resolve the session address from state, so
  // seed it here rather than waiting for the page to connect.
  if (session.factoryProjectId) {
    await live.state.set({
      factoryProjectId: session.factoryProjectId,
      ...(session.projectRepositoryId ? { projectRepositoryId: session.projectRepositoryId } : {}),
    });
  }
  return live;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Title writes for one session, one at a time and in the order they were asked
 * for. A title touches the conversation and the session row, so two writers
 * interleaving would leave the two disagreeing, and a regeneration still
 * waiting on its model would replace a title typed after it started.
 */
function createSessionNaming() {
  const inFlight = new Map<string, Promise<string | null>>();
  const tails = new Map<string, Promise<unknown>>();
  const inTurn = <T>(sessionId: string, run: () => Promise<T>): Promise<T> => {
    const turn = (tails.get(sessionId) ?? Promise.resolve()).then(run, run);
    const tail = turn.catch(() => {});
    tails.set(sessionId, tail);
    void tail.then(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    return turn;
  };
  return {
    /** Ask the model for a title. A second ask while one is pending shares its answer. */
    generate(sessionId: string, run: () => Promise<string | null>) {
      const pending = inFlight.get(sessionId);
      if (pending) return pending;
      const started: Promise<string | null> = inTurn(sessionId, run).finally(() => {
        if (inFlight.get(sessionId) === started) inFlight.delete(sessionId);
      });
      inFlight.set(sessionId, started);
      return started;
    },
    /** Store a typed title after every title write asked for before it. */
    rename<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
      // A regeneration asked for after this must run after it, not share the answer of one before it.
      inFlight.delete(sessionId);
      return inTurn(sessionId, run);
    },
  };
}

const OWNER_CONFLICT_MESSAGES = {
  stale_owner: 'Someone else owns this session now',
  branch_owned: 'You already have a session on this branch',
} as const;

function titleModel(modelId: string) {
  return ({ requestContext }: { requestContext: RequestContext }) =>
    resolveModel(modelId, { remapForCodexOAuth: true, requestContext });
}

function projectSessionRoutes(
  path: '/web/source-control/projects/:id/sessions' | '/web/github/projects/:id/sessions',
  options: SourceControlSessionRoutesOptions,
  resolveOwnerProfiles: SessionOwnerProfileResolver,
): ApiRoute[] {
  return [
    registerApiRoute(path, {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const { orgId, userId } = resolved.tenant;
        const projectRepositoryId = c.req.param('id');
        const project = projectRepositoryId
          ? await resolveProjectRepository(options.sourceControls, orgId, projectRepositoryId)
          : null;
        if (!project) return c.json({ error: 'Project repository not found' }, 404);
        const sessions = await project.sourceControl.sessions.list({
          projectRepositoryId: project.project.id,
          viewerUserId: userId,
        });
        const owners = await resolveOwnerProfiles(sessions.map(session => session.userId));
        return c.json({ sessions: sessions.map(session => withOwnerProfile(session, owners)) });
      },
    }),
    registerApiRoute(path, {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const { orgId, userId } = resolved.tenant;
        const projectRepositoryId = c.req.param('id');
        const project = projectRepositoryId
          ? await resolveProjectRepository(options.sourceControls, orgId, projectRepositoryId)
          : null;
        if (!project) return c.json({ error: 'Project repository not found' }, 404);
        let body: unknown;
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'Invalid JSON body' }, 400);
        }
        if (!isJsonObject(body)) return c.json({ error: 'Invalid JSON body' }, 400);
        if (body.baseBranch !== undefined && typeof body.baseBranch !== 'string') {
          return c.json({ error: 'Invalid baseBranch' }, 400);
        }
        const baseBranch = body.baseBranch ?? project.defaultBranch;
        if (!isValidGitRef(baseBranch)) return c.json({ error: 'Invalid baseBranch' }, 400);
        if (
          body.sessionId !== undefined &&
          (typeof body.sessionId !== 'string' || !UUID_PATTERN.test(body.sessionId))
        ) {
          return c.json({ error: 'Invalid sessionId' }, 400);
        }
        const requestedSessionId = body.sessionId;
        const sessionId = requestedSessionId ?? globalThis.crypto.randomUUID();
        if (body.title !== undefined && typeof body.title !== 'string') {
          return c.json({ error: 'Invalid title' }, 400);
        }
        const normalizedTitle = body.title === undefined ? null : normalizeSessionTitle(body.title);
        // Sessions start shared on the Factory. Only a session someone opens for themselves (New session) asks for
        // `private`.
        if (body.visibility !== undefined && body.visibility !== 'private' && body.visibility !== 'org') {
          return c.json({ error: "visibility must be 'private' or 'org'" }, 400);
        }
        const visibility = body.visibility ?? 'org';
        let branch: string;
        if (body.branch === undefined) branch = `${USER_SESSION_BRANCH_PREFIX}${sessionId}`;
        else if (isValidGitRef(body.branch)) branch = body.branch;
        else return c.json({ error: 'Invalid branch' }, 400);

        if (requestedSessionId) {
          const existing = await project.sourceControl.sessions.getBySessionId(sessionId);
          if (existing) {
            if (
              existing.projectRepositoryId !== project.project.id ||
              existing.orgId !== orgId ||
              existing.userId !== userId ||
              existing.branch !== branch
            ) {
              return c.json({ error: 'Session ID conflict' }, 409);
            }
            await startUserSessionConversation(options.controller, existing);
            return c.json({
              session: withCapabilities(existing, {
                recreateSandbox: canRecreateSandbox(options),
                restartSandbox: canRestartSandbox(options),
                takeOwnership: false,
                switchModel: true,
              }),
            });
          }
        }

        const session = await project.sourceControl.sessions
          .create({
            sessionId,
            projectRepositoryId: project.project.id,
            factoryProjectId: project.factoryProjectId,
            orgId,
            userId,
            branch,
            baseBranch,
            title: normalizedTitle,
            visibility,
          })
          .catch(async error => {
            if (!(error instanceof UniqueViolationError) || !requestedSessionId) throw error;
            const conflict = await project.sourceControl.sessions.getBySessionId(sessionId);
            if (!conflict) throw error;
            return conflict;
          });
        if (
          requestedSessionId &&
          (session.sessionId !== sessionId ||
            session.projectRepositoryId !== project.project.id ||
            session.orgId !== orgId ||
            session.userId !== userId ||
            session.branch !== branch)
        ) {
          return c.json({ error: 'Session ID conflict' }, 409);
        }
        await startUserSessionConversation(options.controller, session);
        // The creator owns the session, so no admin check is needed.
        return c.json({
          session: withCapabilities(session, {
            recreateSandbox: canRecreateSandbox(options),
            restartSandbox: canRestartSandbox(options),
            takeOwnership: false,
            switchModel: true,
          }),
        });
      },
    }),
  ];
}

/** The change request a session opened from its own repository, as the workspace panel shows it. */
interface SessionChangeRequest {
  provider: string;
  id: string;
  url: string;
  state: PullRequest['state'];
  merged: boolean;
  headSha: string;
  baseBranch: string;
  /** True when the code host says the branch must be rebased before it can merge. */
  needsRebase: boolean;
}

/**
 * The change request the session opened in the repository it is filed under,
 * read from its code host. `null` when it opened none, or the code host no
 * longer has it.
 */
async function resolveSessionChangeRequest(
  match: { sourceControl: SourceControlStorageHandle; session: SourceControlSession },
  versionControl: VersionControl,
  actingUserId: string,
) {
  const { sourceControl, session } = match;
  if (!session.projectRepositoryId) return null;
  const rows = await sourceControl.sessionRepositories.listBySession({ sessionId: session.sessionId });
  const row = rows.find(candidate => candidate.projectRepositoryId === session.projectRepositoryId);
  if (!row?.changeRequestId) return null;
  const link = await sourceControl.projectRepositories.get({ orgId: session.orgId, id: session.projectRepositoryId });
  const repository = link && (await sourceControl.repositories.get({ orgId: session.orgId, id: link.repositoryId }));
  if (!repository) return null;
  const ref = {
    ...(await versionControl.getRepositoryTarget({ orgId: session.orgId, repositoryId: repository.id })),
    pullRequestId: row.changeRequestId,
    actingUserId,
  };
  const pullRequest = await versionControl.getPullRequest(ref);
  // Matching commits alone cannot distinguish a different branch or a fork at the same tip.
  if (
    !pullRequest ||
    pullRequest.headBranch !== session.branch ||
    pullRequest.headRepositoryExternalId !== repository.externalId
  ) {
    return null;
  }
  return { ref, repository, pullRequest, row };
}

function toSessionChangeRequest(provider: string, pullRequest: PullRequest): SessionChangeRequest {
  return {
    provider,
    id: pullRequest.id,
    url: pullRequest.url,
    state: pullRequest.state,
    merged: pullRequest.merged,
    headSha: pullRequest.headSha,
    baseBranch: pullRequest.baseBranch,
    needsRebase: pullRequest.needsRebase === true,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Transient panel messages. Recovery depends only on the session repository,
 * so losing this cache or reaching the polling deadline cannot lose the pushed tip.
 */
type BackgroundRebase = { id: string } & (
  | { status: 'synced'; headSha: string }
  | { status: 'unsynced'; headSha: string; error: string }
  | { status: 'failed'; error: string }
);

/** How long a finished background rebase stays readable, so a panel opened a little later still learns of it. */
const BACKGROUND_REBASE_RETENTION_MS = 15 * 60_000;

const rebaseConfirmation = z
  .strictObject({
    expectedChangeRequestId: z.string().min(1).optional(),
    expectedBaseBranch: z.string().min(1).optional(),
    expectedHeadSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i),
  })
  .or(z.strictObject({ resumeAttemptId: z.string().uuid() }));

/**
 * The session's newest conversation. A session id is chosen by its creator, so threads found only
 * because their resource matches it may be someone else's: only the session's own thread, or one
 * stamped with its id, counts.
 */
async function newestOwnThread(
  ...[controller, session, workItems]: Parameters<typeof listFactorySessionThreads>
): Promise<Awaited<ReturnType<typeof listFactorySessionThreads>>[number] | undefined> {
  const threads = (await listFactorySessionThreads(controller, session, workItems)).filter(
    candidate => candidate.id === session.sessionId || candidate.metadata?.factorySessionId === session.sessionId,
  );
  return threads.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
}

export function buildSourceControlSessionRoutes(options: SourceControlSessionRoutesOptions): ApiRoute[] {
  const nameSession = createSessionNaming();
  const sandboxBusy = () => json({ error: 'Wait for the rebase to finish before replacing the sandbox.' }, 409);
  const backgroundRebases = new Map<string, BackgroundRebase>();
  const rememberResult = (sessionId: string, result: BackgroundRebase) => {
    backgroundRebases.set(sessionId, result);
    // The panel may never open again. An old timer must not evict a later attempt.
    setTimeout(() => {
      if (backgroundRebases.get(sessionId) === result) backgroundRebases.delete(sessionId);
    }, BACKGROUND_REBASE_RETENTION_MS).unref();
  };
  const resolveOwnerProfiles = createSessionOwnerProfileResolver(options.users);
  const op = (operation: FactoryOperation) => operationRoute(operation, { auth: options.auth });
  return [
    op(
      defineOperation('sessionList', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const { orgId, userId } = orgTenant(ctx.tenant);
          const factoryProjectId = input.param('id');
          const project = factoryProjectId ? await options.projects.get({ orgId, id: factoryProjectId }) : null;
          if (!project) return json({ error: 'Factory not found' }, 404);
          const sessions = await options.projectSessions({ orgId, factoryProjectId: project.id });
          return json({ sessions: sessions.seenBy(userId).sessions });
        },
      }),
    ),
    // Approve or decline the tool call a card's phase session waits on, from the card or a
    // session following it. The session's owner and org admins may; so may the person who
    // filed the card and anyone whose session follows it. The run carries on as its owner.
    op(
      defineOperation('sessionApprovalAnswer', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const body = FACTORY_ROUTE_CONTRACTS.sessionApprovalAnswer.bodySchema.safeParse(
            await input.json().catch(() => null),
          );
          if (!body.success) {
            return json(
              { error: 'Send a decision of "approve" or "decline", and optionally a reason and toolCallId.' },
              400,
            );
          }
          const match = await resolveSession(options.sourceControls, sessionIdOf(input));
          const session = match?.session;
          if (!session) return json({ error: 'Session not found' }, 404);
          const permission = await sessionManagePermission(ctx, tenant, session);
          if (permission === 'not-found') return json({ error: 'Session not found' }, 404);
          const binding =
            session.factoryProjectId && options.workItems?.findActiveRunBindingForSession
              ? await options.workItems.findActiveRunBindingForSession({
                  orgId: session.orgId,
                  factoryProjectId: session.factoryProjectId,
                  sessionId: session.sessionId,
                })
              : null;
          if (permission !== 'allowed' && !(await followsCard(options, binding?.workItemId, tenant))) {
            return json(
              { error: "Only the session's owner, an organization admin, or someone following its card can answer." },
              403,
            );
          }
          const controller = options.controller;
          if (!controller) return json({ error: 'Sessions are not available on this server.' }, 503);
          const { decision, reason } = body.data;
          let answered: { toolCallId: string; toolName: string };
          try {
            answered = await answerParkedCall(
              { messaging: async () => ({ controller }) as never },
              {
                session,
                ...(body.data.toolCallId ? { toolCallId: body.data.toolCallId } : {}),
                decision,
                declineReason: reason ?? (ctx.surface === 'mcp' ? 'Declined over MCP.' : 'Declined from the card.'),
              },
            );
          } catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 409);
          }
          const { toolCallId, toolName } = answered;
          const origin = ctx.origin();
          await options.audit?.record({
            orgId: session.orgId,
            actorId: tenant.userId,
            actorType: 'human',
            ...(origin.actorProfile ? { actorProfile: origin.actorProfile } : {}),
            context: origin.context,
            action: decision === 'approve' ? 'factory.run.approved' : 'factory.run.dismissed',
            ...(session.factoryProjectId ? { factoryProjectId: session.factoryProjectId } : {}),
            targets: [
              { type: 'session', id: session.sessionId },
              ...(binding ? [{ type: 'work_item' as const, id: binding.workItemId }] : []),
            ],
            metadata: { toolCallId, toolName, sessionId: session.sessionId, decision, cause: ctx.surface },
          });
          return json({ answered: decision, sessionId: session.sessionId, toolCallId, toolName });
        },
      }),
    ),
    ...projectSessionRoutes('/web/source-control/projects/:id/sessions', options, resolveOwnerProfiles),
    // Compatibility for existing clients; new code uses the provider-neutral path.
    ...projectSessionRoutes('/web/github/projects/:id/sessions', options, resolveOwnerProfiles),
    op(
      defineOperation('sessionGet', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const readable = await resolveReadableSession(options, sessionIdOf(input), tenant);
          if (!readable) return json({ error: 'Session not found' }, 404);
          const { session, resourceId } = readable;
          const owners = await resolveOwnerProfiles([session.userId]);
          const canRebase = canRebaseChangeRequest(options, readable.sourceControl);
          const manages =
            (canRecreateSandbox(options) || canRebase) &&
            (await sessionManagePermission(ctx, tenant, session)) === 'allowed';
          const recreateSandbox = canRecreateSandbox(options) && manages;
          const refusal = session.userId === tenant.userId ? undefined : await ownershipRefusal(session, options);
          return json({
            session: {
              ...withCapabilities(withOwnerProfile(session, owners), {
                recreateSandbox,
                restartSandbox: recreateSandbox && canRestartSandbox(options),
                takeOwnership: refusal === null,
                switchModel: await canSwitchSessionModel(ctx.isAdmin, session, tenant),
                ...(canRebase && manages ? { rebaseChangeRequest: true as const } : {}),
                ...(refusal?.lock ? { ownershipLock: refusal.lock } : {}),
              }),
              // The client opens the session by its id and creates it under this resource.
              resourceId,
            },
          });
        },
      }),
    ),
    // Start a session's sandbox without sending it a message, for the Files tab.
    // Brings the controller session online as the row's owner, as a delivered
    // message would, then starts its sandbox; a running sandbox returns at once.
    op(
      defineOperation('sessionSandboxStart', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const match = await resolveSession(options.sourceControls, sessionIdOf(input));
          const session = match?.session;
          if (!session) return json({ error: 'Session not found' }, 404);
          const permission = await sessionManagePermission(ctx, tenant, session);
          if (permission === 'not-found') return json({ error: 'Session not found' }, 404);
          if (permission === 'forbidden') {
            return json({ error: "Only the session's owner or an organization admin can start its sandbox." }, 403);
          }
          const controller = options.controller;
          if (!controller) return json({ error: 'Sessions are not available on this server.' }, 503);

          try {
            const live =
              (await controller.getSession(session.sessionId)) ??
              (await startUserSessionConversation(
                controller,
                session,
                await sessionMemoryResourceId(controller, session, options.workItems),
              ));
            const sandbox = live?.getWorkspace()?.sandbox;
            if (!sandbox?.start) return json({ error: 'This session has no sandbox to start.' }, 409);
            await sandbox.start();
            return json({ started: true });
          } catch (error) {
            console.error('[Factory Sessions] Failed to start session sandbox', {
              sessionId: session.sessionId,
              error,
            });
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
          }
        },
      }),
    ),
    op(
      defineOperation('sessionSandboxRestart', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const match = await resolveSession(options.sourceControls, sessionIdOf(input));
          const session = match?.session;
          if (!match || !session) return json({ error: 'Session not found' }, 404);
          const permission = await sessionManagePermission(ctx, tenant, session);
          if (permission === 'not-found') return json({ error: 'Session not found' }, 404);
          if (permission === 'forbidden') {
            return json({ error: "Only the session's owner or an organization admin can restart its sandbox." }, 403);
          }
          const sessionRetirement = options.sessionRetirement;
          if (!sessionRetirement || !canRestartSandbox(options)) {
            return json({ error: 'Restarting sandboxes is not available on this server.' }, 503);
          }

          const aborted = await abortActiveRun(
            options.controller,
            session.sessionId,
            options.abortSettleTimeoutMs ?? ABORT_SETTLE_TIMEOUT_MS,
          );
          const sandboxTarget = {
            sourceControl: match.sourceControl,
            orgId: session.orgId,
            sessionId: session.sessionId,
          };
          try {
            let outcome: Awaited<ReturnType<typeof sessionRetirement.restartSessionSandbox>>;
            try {
              outcome = await sessionRetirement.restartSessionSandbox(sandboxTarget);
            } catch (error) {
              if (!isSandboxGoneError(error)) throw error;
              // Its files are gone with it, so a fresh sandbox loses nothing more.
              if (isCheckoutHeld(session.sessionId)) return sandboxBusy();
              if ((await sessionRetirement.recreateSessionSandbox(sandboxTarget)) === 'not-found') {
                return json({ error: 'Session not found' }, 404);
              }
              return json({ restarted: false, recreated: true, aborted });
            }
            if (outcome === 'not-found') return json({ error: 'Session not found' }, 404);
            if (outcome === 'not-here') {
              return json({ error: 'This session has no sandbox running yet. Send a message to start one.' }, 409);
            }
            return json({ restarted: true, recreated: false, aborted });
          } catch (error) {
            console.error('[Factory Sessions] Failed to restart session sandbox', {
              sessionId: session.sessionId,
              error,
            });
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
          }
        },
      }),
    ),
    op(
      defineOperation('sessionSandboxRecreate', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const match = await resolveSession(options.sourceControls, sessionIdOf(input));
          const session = match?.session;
          if (!match || !session) return json({ error: 'Session not found' }, 404);
          const permission = await sessionManagePermission(ctx, tenant, session);
          if (permission === 'not-found') return json({ error: 'Session not found' }, 404);
          if (permission === 'forbidden') {
            return json({ error: "Only the session's owner or an organization admin can recreate its sandbox." }, 403);
          }
          const sessionRetirement = options.sessionRetirement;
          if (!sessionRetirement || !canRecreateSandbox(options)) {
            return json({ error: 'Recreating sandboxes is not available on this server.' }, 503);
          }

          // Avoid aborting a run waiting behind a rebase. Recheck after the asynchronous abort
          // so the destructive request cannot be queued for later if a rebase started meanwhile.
          if (isCheckoutHeld(session.sessionId)) return sandboxBusy();
          const aborted = await abortActiveRun(
            options.controller,
            session.sessionId,
            options.abortSettleTimeoutMs ?? ABORT_SETTLE_TIMEOUT_MS,
          );
          try {
            if (isCheckoutHeld(session.sessionId)) return sandboxBusy();
            const outcome = await sessionRetirement.recreateSessionSandbox({
              sourceControl: match.sourceControl,
              orgId: session.orgId,
              sessionId: session.sessionId,
            });
            if (outcome === 'not-found') return json({ error: 'Session not found' }, 404);
            return json({ recreated: true, aborted });
          } catch (error) {
            console.error('[Factory Sessions] Failed to recreate session sandbox', {
              sessionId: session.sessionId,
              error,
            });
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
          }
        },
      }),
    ),
    // The change request the session opened, for the workspace panel: whether
    // it needs a rebase, and whether this viewer may ask for one.
    registerApiRoute('/web/user-sessions/:sessionId/change-request', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const readable = await resolveReadableSession(options, c.req.param('sessionId'), resolved.tenant);
        if (!readable) return c.json({ error: 'Session not found' }, 404);
        const versionControl = options.versionControls?.get(readable.sourceControl.integrationId);
        if (!versionControl) return c.json({ changeRequest: null, canRebase: false });
        try {
          const found = await resolveSessionChangeRequest(readable, versionControl, resolved.tenant.userId);
          if (!found) return c.json({ changeRequest: null, canRebase: false });
          const canRebase =
            canRebaseChangeRequest(options, readable.sourceControl) &&
            (await sessionManagePermission(resolved, resolved.tenant, readable.session)) === 'allowed';
          const pending = found.row.pendingRebase;
          const cached = backgroundRebases.get(readable.session.id);
          let rebase: BackgroundRebase | { id: string; status: 'pending' | 'recoverable' } | undefined = cached;
          if (pending) {
            if (isCheckoutHeld(readable.session.sessionId)) rebase = { id: pending.id, status: 'pending' };
            else if (cached?.id !== pending.id) rebase = { id: pending.id, status: 'recoverable' };
          } else if (cached?.status === 'unsynced') {
            rebase = undefined;
          }
          return c.json({
            changeRequest: toSessionChangeRequest(readable.sourceControl.integrationId, found.pullRequest),
            canRebase,
            ...(rebase ? { rebase } : {}),
          });
        } catch (error) {
          console.error('[Factory Sessions] Failed to read the session change request', {
            sessionId: readable.session.sessionId,
            error,
          });
          return c.json({ error: errorMessage(error) }, 502);
        }
      },
    }),
    // Rebase the session's change request on its code host, then move the
    // session's checkout onto the rebased branch so its next push is a plain
    // fast-forward. The person clicking is the approval: the session's owner
    // or an org admin. Nothing is force-pushed from the sandbox, and the
    // checkout is only moved when everything in it is already on the code host.
    registerApiRoute('/web/user-sessions/:sessionId/change-request/rebase', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const match = await resolveSession(options.sourceControls, c.req.param('sessionId'));
        const session = match?.session;
        if (!match || !session) return c.json({ error: 'Session not found' }, 404);
        const permission = await sessionManagePermission(resolved, resolved.tenant, session);
        if (permission === 'not-found') return c.json({ error: 'Session not found' }, 404);
        if (permission === 'forbidden') {
          return c.json(
            { error: "Only the session's owner or an organization admin can rebase its change request." },
            403,
          );
        }
        if (options.crossProcess) {
          // Another process could run this session's agent on the checkout while this one moves it.
          return c.json(
            { error: 'Rebasing a change request is not available while Factory runs as several processes.' },
            503,
          );
        }
        const provider = match.sourceControl.integrationId;
        const versionControl = options.versionControls?.get(provider);
        const controller = options.controller;
        if (!versionControl?.rebasePullRequest || !controller) {
          return c.json({ error: 'Rebasing a change request is not available for this session.' }, 503);
        }
        const rebasePullRequest = versionControl.rebasePullRequest;

        let found: Awaited<ReturnType<typeof resolveSessionChangeRequest>>;
        try {
          found = await resolveSessionChangeRequest(match, versionControl, resolved.tenant.userId);
        } catch (error) {
          return c.json({ error: errorMessage(error) }, 502);
        }
        if (!found) return c.json({ error: 'This session has no change request to rebase.' }, 409);
        const { ref, repository, row } = found;
        const resume = row.pendingRebase;
        if (!resume && (found.pullRequest.state !== 'open' || found.pullRequest.merged)) {
          return c.json({ error: 'The change request is no longer open.' }, 409);
        }
        const previousHeadSha = resume?.previousHeadSha ?? found.pullRequest.headSha;
        // The workspace sends the tip shown when its confirmation opened. A bodyless
        // caller requests the current tip, still checked against the sandbox and GitLab.
        if (c.req.raw.body) {
          const confirmation = rebaseConfirmation.safeParse(await c.req.json().catch(() => null));
          if (!confirmation.success) return c.json({ error: 'Invalid rebase confirmation.' }, 400);
          if ('resumeAttemptId' in confirmation.data) {
            if (confirmation.data.resumeAttemptId !== resume?.id) {
              return c.json({ error: 'This rebase is no longer awaiting checkout sync. Refresh the workspace.' }, 409);
            }
          } else {
            const { expectedHeadSha, expectedBaseBranch, expectedChangeRequestId } = confirmation.data;
            // A retry can come from the original confirmation or a client that
            // refreshed the merge request after the rewrite. Neither supplies proof of a push.
            const expected = expectedHeadSha.toLowerCase();
            if (
              (expected !== previousHeadSha.toLowerCase() && expected !== found.pullRequest.headSha.toLowerCase()) ||
              (expectedBaseBranch !== undefined && expectedBaseBranch !== found.pullRequest.baseBranch) ||
              (expectedChangeRequestId !== undefined && expectedChangeRequestId !== found.pullRequest.id)
            ) {
              return c.json({ error: 'Review the updated change request and confirm the rebase again.' }, 409);
            }
          }
        }

        // Reserve the checkout before resolving the live session. A replacement could
        // otherwise finish during getSession and leave us holding a destroyed instance.
        if (options.sessionRetirement?.hasPendingSandboxOperation(session.sessionId)) {
          return c.json({ error: 'The sandbox is changing. Wait for it to finish before rebasing.' }, 409);
        }
        const release = acquireCheckoutHold(session.sessionId);
        if (!release) return c.json({ error: 'This session is already being rebased.' }, 409);
        // Set when a rebase the code host has not finished keeps the hold past this request.
        let handedOff = false;
        try {
          let live: Awaited<ReturnType<typeof controller.getSession>>;
          try {
            live =
              (await controller.getSession(session.sessionId)) ??
              (await startUserSessionConversation(
                controller,
                session,
                await sessionMemoryResourceId(controller, session, options.workItems),
              ));
          } catch (error) {
            console.error('[Factory Sessions] Failed to bring the session online for a rebase', {
              sessionId: session.sessionId,
              error,
            });
            return c.json({ error: errorMessage(error) }, 500);
          }
          if (live?.stream.isActive()) {
            return c.json({ error: 'The agent is working. Wait for it to finish, or stop it, then rebase.' }, 409);
          }
          let sandbox: ExecutableSandbox & { start?: () => Promise<void> };
          let workdir: string;
          let access: Awaited<ReturnType<VersionControl['getRepositoryAccess']>>;
          try {
            const candidate = live?.getWorkspace()?.sandbox as Partial<typeof sandbox> | undefined;
            if (!candidate?.executeCommand) return c.json({ error: 'This session has no sandbox to update.' }, 409);
            sandbox = candidate as typeof sandbox;
            await sandbox.start?.();
            workdir = await resolveSessionWorkdir(session.id, sandbox as never, repository.slug);
            access = await versionControl.getRepositoryAccess({ orgId: session.orgId, repositoryId: repository.id });
          } catch (error) {
            console.error('[Factory Sessions] Failed to reach the session sandbox for a rebase', {
              sessionId: session.sessionId,
              error,
            });
            return c.json({ error: errorMessage(error) }, 500);
          }

          // Only a fresh submission needs preflight. After a rewrite, the old pushed
          // commit is no longer an ancestor of the remote tip. Recovery must verify the
          // provider's outcome first, then run the same guarded checkout sync below.
          if (!resume) {
            try {
              await syncSessionBranchToRemote(sandbox, workdir, {
                branch: session.branch,
                expectedHeadSha: previousHeadSha,
                access,
              });
            } catch (error) {
              return c.json({ error: errorMessage(error) }, 409);
            }
          }

          const id = resume?.id ?? randomUUID();
          const actorId = resume?.actorId ?? resolved.tenant.userId;
          let attempt = resume;
          const save = async (next: PendingSessionRebase | null) => {
            const changed = await match.sourceControl.sessionRepositories.setPendingRebase({
              id: row.id,
              branch: session.branch,
              changeRequestId: ref.pullRequestId,
              expectedId: attempt?.id ?? null,
              attempt: next,
            });
            if (!changed) throw new Error('The session branch or rebase changed. Refresh the workspace.');
            attempt = next ?? undefined;
          };

          const followRebase = async (headSha: string) => {
            // Check that this is still the same attempt before touching the checkout.
            // A retry after a blocked sync must not record a second rebase.
            if (!attempt) throw new Error('Missing the saved rebase attempt.');
            const confirmed = attempt.headSha !== undefined;
            await save({ ...attempt, headSha });
            if (!confirmed) {
              await options.audit
                ?.record({
                  orgId: session.orgId,
                  actorId,
                  action: 'factory.session.change_request_rebased',
                  targets: [
                    { type: 'session', id: session.id, name: session.title ?? session.branch },
                    { type: 'pull_request', id: found.pullRequest.url },
                  ],
                  metadata: { provider, repository: repository.slug, branch: session.branch, previousHeadSha, headSha },
                  factoryProjectId: session.factoryProjectId ?? undefined,
                  projectRepositoryId: session.projectRepositoryId ?? undefined,
                })
                .catch(error => {
                  console.warn('[Factory Sessions] Failed to record the change request rebase', {
                    sessionId: session.sessionId,
                    error,
                  });
                });
            }
            try {
              await syncSessionBranchToRemote(sandbox, workdir, {
                branch: session.branch,
                expectedHeadSha: headSha,
                pushedHeads: [previousHeadSha],
                access,
              });
            } catch (error) {
              // The code host is rebased either way; say so instead of reporting a failed rebase.
              console.error('[Factory Sessions] Rebased the change request but could not update the checkout', {
                sessionId: session.sessionId,
                error,
              });
              return { rebased: true, headSha, checkoutSynced: false as const, error: errorMessage(error) };
            }
            await save(null);
            return { rebased: true, headSha, checkoutSynced: true as const };
          };

          // Keep the durable attempt on a deadline, a provider read error or a
          // storage failure. Only a definite failure rules out a later rewrite.
          const handleFailure = async (error: unknown) => {
            if (error instanceof RebaseFailed && attempt && !attempt.headSha) {
              try {
                await save(null);
                return true;
              } catch (storageError) {
                console.error('[Factory Sessions] Failed to clear a refused rebase', storageError);
              }
            }
            return false;
          };

          let headSha: string;
          try {
            ({ headSha } = await rebasePullRequest({
              ...ref,
              resume,
              beforeSubmit: tips => save({ ...tips, id, actorId }),
              expectedHeadSha: previousHeadSha,
              expectedBranches: {
                baseBranch: found.pullRequest.baseBranch,
                headBranch: session.branch,
                headRepositoryExternalId: repository.externalId,
              },
            }));
          } catch (error) {
            if (!(error instanceof RebasePendingError)) {
              await handleFailure(error);
              return c.json({ error: errorMessage(error) }, 409);
            }
            // The hold lasts until the background wait ends. The saved attempt
            // outlives it if GitLab still has no answer by then.
            handedOff = true;
            backgroundRebases.delete(session.id);
            const finish = async () => {
              try {
                const outcome = await error.waitForOutcome();
                const result = await followRebase(outcome.headSha);
                rememberResult(
                  session.id,
                  result.checkoutSynced
                    ? { id, status: 'synced', headSha: result.headSha }
                    : { id, status: 'unsynced', headSha: result.headSha, error: result.error },
                );
              } catch (outcomeError) {
                if (await handleFailure(outcomeError)) {
                  rememberResult(session.id, { id, status: 'failed', error: errorMessage(outcomeError) });
                }
                console.error('[Factory Sessions] A change request rebase did not finish', {
                  sessionId: session.sessionId,
                  error: outcomeError,
                });
              } finally {
                release();
              }
            };
            void finish();
            return c.json({ rebased: false, pending: true }, 202);
          }
          try {
            const result = await followRebase(headSha);
            if (!result.checkoutSynced && resume?.headSha) return c.json({ error: result.error }, 409);
            backgroundRebases.delete(session.id);
            return c.json(result);
          } catch (error) {
            return c.json({ error: errorMessage(error) }, 500);
          }
        } finally {
          if (!handedOff) release();
        }
      },
    }),
    registerApiRoute('/web/user-sessions/:sessionId/owner', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const { orgId, userId } = resolved.tenant;
        const sessionId = c.req.param('sessionId');
        const readable = await resolveReadableSession(options, sessionId, resolved.tenant);
        if (!readable) return c.json({ error: 'Session not found' }, 404);
        const { sourceControl, session } = readable;
        let body: unknown;
        try {
          body = await c.req.json();
        } catch {
          return c.json({ error: 'Invalid JSON body' }, 400);
        }
        if (!isJsonObject(body) || typeof body.expectedOwnerId !== 'string' || !body.expectedOwnerId.trim()) {
          return c.json({ error: 'Invalid expectedOwnerId' }, 400);
        }
        const expectedOwnerId = body.expectedOwnerId;
        if (session.userId === userId) return c.json({ session });
        const refusal = await ownershipRefusal(session, options);
        if (refusal) return c.json({ error: refusal.error }, refusal.status);
        const transferred = await sourceControl.sessions.transferOwner({
          sessionId,
          expectedUserId: expectedOwnerId,
          toUserId: userId,
        });
        if (transferred.status === 'conflict') {
          const current = transferred.session;
          if (!current || !canViewSourceControlSession(current, resolved.tenant)) {
            return c.json({ error: 'Session not found' }, 404);
          }
          if (current.userId === userId) return c.json({ session: current });
          return c.json(
            {
              error: OWNER_CONFLICT_MESSAGES[transferred.reason],
              reason: transferred.reason,
              currentOwnerId: current.userId,
            },
            409,
          );
        }
        const controller = options.controller;
        // Model calls now bill the taker, so stop the turn; only after the CAS, so a lost race never kills it.
        await abortActiveRun(controller, sessionId, options.abortSettleTimeoutMs ?? ABORT_SETTLE_TIMEOUT_MS);
        // The live host acts as the old owner; the next message starts one as the new.
        if (controller && (await controller.getSession(sessionId))) {
          await controller.deleteSession({ sessionId }).catch(error => {
            console.error('[Factory Sessions] Failed to recycle transferred live session', { sessionId, error });
          });
        }
        const newOwner = (await resolveOwnerProfiles([userId])).get(userId) ?? { id: userId };
        await markOwnerChange(options, transferred.session, newOwner).catch(error => {
          console.error('[Factory Sessions] Failed to mark the ownership change in the transcript', {
            sessionId,
            error,
          });
        });
        await options.audit
          ?.record({
            orgId,
            actorId: userId,
            action: 'factory.session.owner_transferred',
            targets: [{ type: 'session', id: session.id, name: session.title ?? session.branch }],
            metadata: { fromOwnerId: expectedOwnerId, toOwnerId: userId },
            factoryProjectId: session.factoryProjectId ?? undefined,
            projectRepositoryId: session.projectRepositoryId ?? undefined,
          })
          .catch(error => {
            console.error('[Factory Sessions] Failed to record ownership transfer audit event', { sessionId, error });
          });
        return c.json({ session: transferred.session });
      },
    }),
    op(
      defineOperation('sessionDelete', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const match = await resolveSession(options.sourceControls, sessionIdOf(input));
          const session = match?.session;
          if (!match || !session || session.orgId !== tenant.orgId || session.userId !== tenant.userId) {
            return json({ error: 'Session not found' }, 404);
          }
          try {
            await options.controller?.deleteSession({ sessionId: session.sessionId });
          } catch (error) {
            console.error('[Factory Sessions] Failed to tear down live controller session', {
              sessionId: session.sessionId,
              error,
            });
          }
          if (options.sessionRetirement) {
            await options.sessionRetirement.retireSession({
              sourceControl: match.sourceControl,
              ...(options.workItems ? { workItems: options.workItems } : {}),
              orgId: session.orgId,
              sessionId: session.sessionId,
              deleteSession: true,
            });
          } else {
            await options.workItems?.clearSessionReferences({ orgId: session.orgId, sessionId: session.sessionId });
            await match.sourceControl.sessions.delete(session.id);
            void reclaimDeletedSessionSandbox({ session }).catch((error: unknown) => {
              console.error('[Factory Sessions] Failed to reclaim sandbox for deleted session', {
                sessionId: session.sessionId,
                sandboxId: session.sandboxId,
                error,
              });
            });
          }
          return json({ removed: true });
        },
      }),
    ),
    op(
      defineOperation('sessionVisibilityUpdate', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const body = FACTORY_ROUTE_CONTRACTS.sessionVisibilityUpdate.bodySchema.safeParse(
            await input.json().catch(() => undefined),
          );
          if (!body.success) return json({ error: "visibility must be 'private' or 'org'" }, 400);
          const { visibility } = body.data;
          const sessionId = sessionIdOf(input);
          const match = await resolveSession(options.sourceControls, sessionId);
          const row = match?.session;
          // Only the owner may share or unshare; everyone else gets the same 404
          // as a missing session so org-visible ids are not confirmed either.
          if (!match || !row || row.orgId !== tenant.orgId || row.userId !== tenant.userId) {
            return json({ error: 'Session not found' }, 404);
          }
          // Without work-item storage there's no telling whether this is a Factory
          // run, so refuse rather than let a run be made private.
          if (!options.workItems) {
            return json(
              {
                error:
                  "Session visibility can't be changed yet: Factory storage is still starting up. Try again in a moment.",
              },
              503,
            );
          }
          // Only sessions a person started in the UI can change. Factory runs and
          // Slack threads keep the visibility they were created with: runs and
          // channel threads stay with the team, Slack DMs stay private.
          if (row.branch.startsWith(SLACK_SESSION_BRANCH_PREFIX) || (await isRunBound(row, options.workItems))) {
            return json({ error: 'Only user sessions can change visibility' }, 409);
          }
          // Sharing puts the session on its Factory's memory; without a Factory there is nowhere to share it to.
          if (visibility === 'org' && !row.factoryProjectId) {
            return json({ error: "This session isn't linked to a Factory, so it can't be shared." }, 409);
          }
          const resourceId = userSessionResourceFor(row, visibility);
          const controller = options.controller;
          // The resource says who may read a session, so its threads move with it.
          const threadIds = controller ? await sessionThreadsToMove(controller, row, resourceId) : [];
          if (threadIds.length > 0 && !options.moveThread) {
            return json({ error: 'Changing session visibility is not available on this server.' }, 503);
          }
          if (controller?.listActiveThreadRuns().some(run => threadIds.includes(run.threadId))) {
            return json({ error: 'Wait for the session to finish its run before changing visibility' }, 409);
          }
          // Write in the order that fails closed: threads leave the Factory before the
          // row says private, and the row says shared before threads reach the Factory.
          // A failed move then leaves the session less visible, never more, and a retry
          // moves what is left.
          const moveThreads = async (to: string) => {
            for (const threadId of threadIds) await options.moveThread!({ threadId, resourceId: to });
          };
          if (visibility === 'private') await moveThreads(resourceId);
          const updated = await match.sourceControl.sessions.setVisibility({
            sessionId,
            visibility,
            expectedUserId: row.userId,
          });
          if (!updated) {
            // A teammate took the shared session after the read: its threads go back to the Factory.
            if (visibility === 'private') await moveThreads(userSessionResourceFor(row, 'org'));
            return json({ error: 'Session not found' }, 404);
          }
          if (visibility === 'org') await moveThreads(resourceId);
          // A live session keeps the resource it started on. Drop it so the next
          // request resumes on its moved thread, or point it at the new resource
          // when it has no thread to resume from yet.
          const live = await controller?.getSession(sessionId);
          if (live && threadIds.length > 0) await controller!.deleteSession({ sessionId });
          else if (live) await controller!.setResourceId(live, { resourceId });
          const owners = await resolveOwnerProfiles([updated.userId]);
          return json({ session: withOwnerProfile(updated, owners) });
        },
      }),
    ),
    op(
      defineOperation('sessionTitleUpdate', {
        access: 'write',
        effect: 'destructive',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const body = FACTORY_ROUTE_CONTRACTS.sessionTitleUpdate.bodySchema.safeParse(
            await input.json().catch(() => null),
          );
          const title = body.success ? normalizeSessionTitle(body.data.title) : null;
          if (!title) return json({ error: 'Enter a title for the session.' }, 400);
          const sessionId = sessionIdOf(input);
          const match = await resolveSession(options.sourceControls, sessionId);
          const row = match?.session;
          // Only the owner may rename; everyone else gets the same 404 as a missing session.
          if (!match || !row || row.orgId !== tenant.orgId || row.userId !== tenant.userId) {
            return json({ error: 'Session not found' }, 404);
          }
          if (!options.controller || !options.renameThread) {
            return json({ error: 'Renaming sessions is not available on this server.' }, 503);
          }
          const thread = await newestOwnThread(options.controller, row, options.workItems);
          // The first reply names a new conversation, which would replace a title set before it.
          if (!thread) return json({ error: 'This session has no conversation to name yet.' }, 409);
          const renameThread = options.renameThread;
          const renamed = await nameSession.rename(sessionId, async () => {
            // Waiting behind an earlier title write can outlast the owner check above.
            const current = await match.sourceControl.sessions.getBySessionId(sessionId);
            if (current?.userId !== tenant.userId) return false;
            // The thread goes first: its pin is what keeps the next automatic title off the row.
            await renameThread({ threadId: thread.id, title });
            await match.sourceControl.sessions.rename({ sessionId, title });
            return true;
          });
          if (!renamed) return json({ error: 'Session not found' }, 404);
          return json({ title });
        },
      }),
    ),
    op(
      defineOperation('sessionTitleGenerate', {
        access: 'write',
        effect: 'change',
        handle: async (input, ctx) => {
          const tenant = orgTenant(ctx.tenant);
          const sessionId = sessionIdOf(input);
          const match = await resolveSession(options.sourceControls, sessionId);
          const row = match?.session;
          if (!match || !row || row.orgId !== tenant.orgId || row.userId !== tenant.userId) {
            return json({ error: 'Session not found' }, 404);
          }
          if (!options.controller) return json({ error: 'Sessions are not available on this server.' }, 503);
          const thread = await newestOwnThread(options.controller, row, options.workItems);
          if (!thread) return json({ error: 'This session has no conversation to name yet.' }, 409);
          const stored = await options.memorySettings.get({ orgId: row.orgId, userId: row.userId });
          const requestContext = new RequestContext();
          requestContext.set('user', { workosId: row.userId, organizationId: row.orgId });
          try {
            const title = await nameSession.generate(sessionId, async () => {
              const generated = await options.controller!.generateThreadTitle({
                threadId: thread.id,
                sessionId,
                requestContext,
                ...(stored?.observerModelId ? { model: titleModel(stored.observerModelId) } : {}),
              });
              const named = generated ? normalizeSessionTitle(generated) : null;
              if (named) await match.sourceControl.sessions.rename({ sessionId, title: named });
              return named;
            });
            if (!title) return json({ error: 'The model returned an empty title. Try again.' }, 502);
            return json({ title });
          } catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
          }
        },
      }),
    ),
  ];
}
