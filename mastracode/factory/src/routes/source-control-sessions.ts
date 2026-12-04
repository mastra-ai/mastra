import { SLACK_SESSION_BRANCH_PREFIX, USER_SESSION_BRANCH_PREFIX } from '@internal/factory-contract';
import type { MountedMastraCode } from '@mastra/code-sdk';
import { resolveModel } from '@mastra/code-sdk/agents/model';
import { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import { createSignal } from '@mastra/core/signals';
import { UniqueViolationError } from '@mastra/core/storage';
import type { FactorySandbox } from '@mastra/core/workspace';
import type { Context } from 'hono';

import { z } from 'zod';
import { reclaimDeletedSessionSandbox } from '../integrations/github/sandbox-release.js';
import { isValidGitRef } from '../sandbox/git-ref.js';
import type { SessionRetirementCoordinator } from '../sandbox/session-retirement.js';
import { peekSessionSandbox } from '../sandbox/session-sandbox.js';
import { assertVaultSandboxCaller, sessionSandboxCredentialMode, vaultOwnerRefusal } from '../sandbox/vault.js';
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
  ProjectRepository,
  SourceControlSession,
  SourceControlStorageHandle,
} from '../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { answerParkedCall } from '../tools/approval-tools.js';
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
  projects: Pick<FactoryProjectsStorage, 'get'>;
  users?: SessionOwnerUserProvider;
  projectSessions: ProjectSessionsReader;
  controller?: MountedMastraCode['controller'];
  audit?: AuditRecorder;
  memorySettings: Pick<MemorySettingsStorage, 'get'>;
  sessionRetirement?: SessionRetirementCoordinator;
  /** Whether the host sandbox can recreate a session's sandbox (false for local). */
  sandboxRecreateSupported?: boolean;
  /**
   * Whether this host's sandboxes can act with their owner's credential vault (the platform provider). The
   * Files-tab start restricts non-owners only when the sandbox is positively known to use the vault.
   */
  vaultSandboxes?: boolean;
  sandbox?: FactorySandbox;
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
  c: RouteContext,
  auth: RouteAuth,
  tenant: { orgId: string; userId: string },
  session: SourceControlSession,
): Promise<SessionManagePermission> {
  if (session.orgId !== tenant.orgId) return 'not-found';
  const isOwner = session.userId === tenant.userId;
  if (session.visibility === 'private' && !isOwner) return 'not-found';
  if (isOwner) return 'allowed';
  return (await auth.isOrganizationAdmin(c, session.orgId)) ? 'allowed' : 'forbidden';
}

const parkedApprovalAnswerSchema = z
  .object({
    decision: z.enum(['approve', 'decline']),
    reason: z.string().trim().min(1).max(1000).optional(),
    toolCallId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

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

/**
 * Release only a positively identified vault sandbox. Token and unknown-mode VMs retain their prior lifecycle.
 */
async function sandboxBoundToPreviousOwner(
  options: SourceControlSessionRoutesOptions,
  session: SourceControlSession,
  newOwnerId: string,
): Promise<boolean> {
  if (!options.vaultSandboxes) return false;
  if (session.sandboxCredentialMode) return session.sandboxCredentialMode === 'vault' && session.userId !== newOwnerId;
  const mode = await sessionSandboxCredentialMode(session, options.sandbox);
  if (mode) return mode === 'vault' && session.userId !== newOwnerId;
  const existing = peekSessionSandbox(session.id)?.sandbox;
  if (!existing) return false;
  return assertVaultSandboxCaller(existing, {
    ownerId: session.userId,
    callerId: newOwnerId,
    sessionId: session.sessionId,
  }).then(
    () => false,
    () => true,
  );
}

function canRecreateSandbox(options: SourceControlSessionRoutesOptions): boolean {
  return Boolean(options.sessionRetirement) && options.sandboxRecreateSupported === true;
}

/** Why a session the viewer could otherwise take keeps its owner, so the UI can say so. */
type OwnershipLock = 'slack-thread' | 'side-session' | 'card';

type SessionCapabilities = {
  recreateSandbox: boolean;
  takeOwnership: boolean;
  switchModel: boolean;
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

async function resolveOrgTenant(
  c: RouteContext,
  auth: RouteAuth,
): Promise<{ tenant: { orgId: string; userId: string } } | { response: Response }> {
  await auth.ensureUser(c);
  const tenant = auth.tenant(c);
  if (!tenant) return { response: c.json({ error: 'unauthorized', reason: 'auth_required' }, 401) };
  if (!tenant.orgId) {
    return {
      response: c.json(
        {
          error: 'organization_required',
          message: 'Source-control sessions require an organization.',
        },
        403,
      ),
    };
  }
  return { tenant: { orgId: tenant.orgId, userId: tenant.userId } };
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
            takeOwnership: false,
            switchModel: true,
          }),
        });
      },
    }),
  ];
}

export function buildSourceControlSessionRoutes(options: SourceControlSessionRoutesOptions): ApiRoute[] {
  const nameSession = createSessionNaming();
  const resolveOwnerProfiles = createSessionOwnerProfileResolver(options.users);
  return [
    registerApiRoute('/web/factory/projects/:id/sessions', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const { orgId, userId } = resolved.tenant;
        const factoryProjectId = c.req.param('id');
        const project = factoryProjectId ? await options.projects.get({ orgId, id: factoryProjectId }) : null;
        if (!project) return c.json({ error: 'Factory not found' }, 404);
        const sessions = await options.projectSessions({ orgId, factoryProjectId: project.id });
        return c.json({ sessions: sessions.seenBy(userId).sessions });
      },
    }),
    // Approve or decline the tool call a card's phase session waits on, from the card or a
    // session following it. The session's owner and org admins may; so may the person who
    // filed the card and anyone whose session follows it. The run carries on as its owner.
    registerApiRoute('/web/user-sessions/:sessionId/parked-approval', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const body = parkedApprovalAnswerSchema.safeParse(await c.req.json().catch(() => null));
        if (!body.success) {
          return c.json(
            { error: 'Send a decision of "approve" or "decline", and optionally a reason and toolCallId.' },
            400,
          );
        }
        const match = await resolveSession(options.sourceControls, c.req.param('sessionId'));
        const session = match?.session;
        if (!session) return c.json({ error: 'Session not found' }, 404);
        const permission = await sessionManagePermission(loose(c), options.auth, resolved.tenant, session);
        if (permission === 'not-found') return c.json({ error: 'Session not found' }, 404);
        const binding =
          session.factoryProjectId && options.workItems?.findActiveRunBindingForSession
            ? await options.workItems.findActiveRunBindingForSession({
                orgId: session.orgId,
                factoryProjectId: session.factoryProjectId,
                sessionId: session.sessionId,
              })
            : null;
        if (permission !== 'allowed' && !(await followsCard(options, binding?.workItemId, resolved.tenant))) {
          return c.json(
            { error: "Only the session's owner, an organization admin, or someone following its card can answer." },
            403,
          );
        }
        const controller = options.controller;
        if (!controller) return c.json({ error: 'Sessions are not available on this server.' }, 503);
        const { decision, reason } = body.data;
        let answered: { toolCallId: string; toolName: string };
        try {
          answered = await answerParkedCall(
            { messaging: async () => ({ controller }) as never },
            {
              session,
              ...(body.data.toolCallId ? { toolCallId: body.data.toolCallId } : {}),
              decision,
              declineReason: reason ?? 'Declined from the card.',
            },
          );
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
        }
        const { toolCallId, toolName } = answered;
        await options.audit?.record({
          orgId: session.orgId,
          actorId: resolved.tenant.userId,
          actorType: 'human',
          action: decision === 'approve' ? 'factory.run.approved' : 'factory.run.dismissed',
          ...(session.factoryProjectId ? { factoryProjectId: session.factoryProjectId } : {}),
          targets: [
            { type: 'session', id: session.sessionId },
            ...(binding ? [{ type: 'work_item' as const, id: binding.workItemId }] : []),
          ],
          metadata: { toolCallId, toolName, sessionId: session.sessionId, decision, cause: 'web' },
        });
        return c.json({ answered: decision, sessionId: session.sessionId, toolCallId, toolName });
      },
    }),
    ...projectSessionRoutes('/web/source-control/projects/:id/sessions', options, resolveOwnerProfiles),
    // Compatibility for existing clients; new code uses the provider-neutral path.
    ...projectSessionRoutes('/web/github/projects/:id/sessions', options, resolveOwnerProfiles),
    registerApiRoute('/web/user-sessions/:sessionId', {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const readable = await resolveReadableSession(options, c.req.param('sessionId'), resolved.tenant);
        if (!readable) return c.json({ error: 'Session not found' }, 404);
        const { session, resourceId } = readable;
        const owners = await resolveOwnerProfiles([session.userId]);
        const recreateSandbox =
          canRecreateSandbox(options) &&
          (await sessionManagePermission(loose(c), options.auth, resolved.tenant, session)) === 'allowed';
        const refusal =
          session.userId === resolved.tenant.userId ? undefined : await ownershipRefusal(session, options);
        return c.json({
          session: {
            ...withCapabilities(withOwnerProfile(session, owners), {
              recreateSandbox,
              takeOwnership: refusal === null,
              switchModel: await canSwitchSessionModel(loose(c), options.auth, session, resolved.tenant),
              ...(refusal?.lock ? { ownershipLock: refusal.lock } : {}),
            }),
            // The client opens the session by its id and creates it under this resource.
            resourceId,
          },
        });
      },
    }),
    // Start a session's sandbox without sending it a message, for the Files tab.
    // Brings the controller session online as the row's owner, as a delivered
    // message would, then starts its sandbox; a running sandbox returns at once.
    registerApiRoute('/web/user-sessions/:sessionId/sandbox/start', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const match = await resolveSession(options.sourceControls, c.req.param('sessionId'));
        const session = match?.session;
        if (!session) return c.json({ error: 'Session not found' }, 404);
        const permission = await sessionManagePermission(loose(c), options.auth, resolved.tenant, session);
        if (permission === 'not-found') return c.json({ error: 'Session not found' }, 404);
        if (permission === 'forbidden') {
          return c.json({ error: "Only the session's owner or an organization admin can start its sandbox." }, 403);
        }
        const controller = options.controller;
        if (!controller) return c.json({ error: 'Sessions are not available on this server.' }, 503);

        // A vault sandbox acts with the credential vault of the user it was built for, so only that user may
        // start it. Anyone else (an org admin, or a new owner before the previous owner's sandbox is released)
        // is refused only after a positive vault report. Read-only discovery never starts a sandbox;
        // token and unknown-mode sessions retain their prior startup behavior.
        {
          const online = await controller.getSession(session.sessionId);
          const existing = peekSessionSandbox(session.id)?.sandbox ?? online?.getWorkspace()?.sandbox;
          const refusal = existing
            ? await assertVaultSandboxCaller(existing, {
                ownerId: session.userId,
                callerId: resolved.tenant.userId,
                sessionId: session.sessionId,
              }).then(
                () => undefined,
                (error: unknown) => error,
              )
            : options.vaultSandboxes &&
                (await sessionSandboxCredentialMode(session, options.sandbox)) === 'vault' &&
                resolved.tenant.userId !== session.userId
              ? vaultOwnerRefusal(session.sessionId)
              : undefined;
          if (refusal) {
            return c.json(
              { error: "Only the session's owner can start a sandbox that may use their credential vault." },
              403,
            );
          }
        }

        try {
          const live =
            (await controller.getSession(session.sessionId)) ??
            (await startUserSessionConversation(
              controller,
              session,
              await sessionMemoryResourceId(controller, session, options.workItems),
            ));
          const sandbox = live?.getWorkspace()?.sandbox;
          if (!sandbox?.start) return c.json({ error: 'This session has no sandbox to start.' }, 409);
          await sandbox.start();
          return c.json({ started: true });
        } catch (error) {
          console.error('[Factory Sessions] Failed to start session sandbox', { sessionId: session.sessionId, error });
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      },
    }),
    registerApiRoute('/web/user-sessions/:sessionId/sandbox/recreate', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const match = await resolveSession(options.sourceControls, c.req.param('sessionId'));
        const session = match?.session;
        if (!match || !session) return c.json({ error: 'Session not found' }, 404);
        const permission = await sessionManagePermission(loose(c), options.auth, resolved.tenant, session);
        if (permission === 'not-found') return c.json({ error: 'Session not found' }, 404);
        if (permission === 'forbidden') {
          return c.json({ error: "Only the session's owner or an organization admin can recreate its sandbox." }, 403);
        }
        const sessionRetirement = options.sessionRetirement;
        if (!sessionRetirement || !canRecreateSandbox(options)) {
          return c.json({ error: 'Recreating sandboxes is not available on this server.' }, 503);
        }

        const aborted = await abortActiveRun(
          options.controller,
          session.sessionId,
          options.abortSettleTimeoutMs ?? ABORT_SETTLE_TIMEOUT_MS,
        );
        try {
          const outcome = await sessionRetirement.recreateSessionSandbox({
            sourceControl: match.sourceControl,
            orgId: session.orgId,
            sessionId: session.sessionId,
          });
          if (outcome === 'not-found') return c.json({ error: 'Session not found' }, 404);
          return c.json({ recreated: true, aborted });
        } catch (error) {
          console.error('[Factory Sessions] Failed to recreate session sandbox', {
            sessionId: session.sessionId,
            error,
          });
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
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
        // A vault sandbox was built for the previous owner and acts with their credential vault. The transfer
        // clears its id in the same write, so no instance built from here on can resume it as the new owner.
        const releaseSandbox = await sandboxBoundToPreviousOwner(options, session, userId);
        if (releaseSandbox && !options.sessionRetirement) {
          return c.json(
            { error: "Can't release the previous owner's sandbox here, so ownership was not changed." },
            503,
          );
        }
        const transferred = await sourceControl.sessions.transferOwner({
          sessionId,
          expectedUserId: expectedOwnerId,
          toUserId: userId,
          ...(releaseSandbox ? { releaseSandbox } : {}),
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
        // Destroy the previous owner's VM. Its id is already off the session, so a failure leaves a VM nobody
        // can reach from the session, which the provider reaps when idle.
        if (releaseSandbox) {
          await options.sessionRetirement
            ?.releasePreviousOwnerSandbox({
              sourceControl,
              orgId,
              sessionId,
              previousOwnerId: expectedOwnerId,
              sandboxId: transferred.releasedSandboxId ?? null,
            })
            .catch(error => {
              console.error("[Factory Sessions] Failed to destroy the previous owner's sandbox", { sessionId, error });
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
    registerApiRoute('/web/user-sessions/:sessionId', {
      method: 'DELETE',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const match = await resolveSession(options.sourceControls, c.req.param('sessionId'));
        const session = match?.session;
        if (
          !match ||
          !session ||
          session.orgId !== resolved.tenant.orgId ||
          session.userId !== resolved.tenant.userId
        ) {
          return c.json({ error: 'Session not found' }, 404);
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
        return c.json({ removed: true });
      },
    }),
    registerApiRoute('/web/user-sessions/:sessionId/visibility', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const body = (await c.req.json().catch(() => undefined)) as { visibility?: unknown } | undefined;
        const visibility = body?.visibility;
        if (visibility !== 'private' && visibility !== 'org') {
          return c.json({ error: "visibility must be 'private' or 'org'" }, 400);
        }
        const sessionId = c.req.param('sessionId');
        const match = await resolveSession(options.sourceControls, sessionId);
        const row = match?.session;
        // Only the owner may share or unshare; everyone else gets the same 404
        // as a missing session so org-visible ids are not confirmed either.
        if (!match || !row || row.orgId !== resolved.tenant.orgId || row.userId !== resolved.tenant.userId) {
          return c.json({ error: 'Session not found' }, 404);
        }
        // Without work-item storage there's no telling whether this is a Factory
        // run, so refuse rather than let a run be made private.
        if (!options.workItems) {
          return c.json(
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
          return c.json({ error: 'Only user sessions can change visibility' }, 409);
        }
        // Sharing puts the session on its Factory's memory; without a Factory there is nowhere to share it to.
        if (visibility === 'org' && !row.factoryProjectId) {
          return c.json({ error: "This session isn't linked to a Factory, so it can't be shared." }, 409);
        }
        const resourceId = userSessionResourceFor(row, visibility);
        const controller = options.controller;
        // The resource says who may read a session, so its threads move with it.
        const threadIds = controller ? await sessionThreadsToMove(controller, row, resourceId) : [];
        if (threadIds.length > 0 && !options.moveThread) {
          return c.json({ error: 'Changing session visibility is not available on this server.' }, 503);
        }
        if (controller?.listActiveThreadRuns().some(run => threadIds.includes(run.threadId))) {
          return c.json({ error: 'Wait for the session to finish its run before changing visibility' }, 409);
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
          return c.json({ error: 'Session not found' }, 404);
        }
        if (visibility === 'org') await moveThreads(resourceId);
        // A live session keeps the resource it started on. Drop it so the next
        // request resumes on its moved thread, or point it at the new resource
        // when it has no thread to resume from yet.
        const live = await controller?.getSession(sessionId);
        if (live && threadIds.length > 0) await controller!.deleteSession({ sessionId });
        else if (live) await controller!.setResourceId(live, { resourceId });
        const owners = await resolveOwnerProfiles([updated.userId]);
        return c.json({ session: withOwnerProfile(updated, owners) });
      },
    }),
    registerApiRoute('/web/user-sessions/:sessionId/title', {
      method: 'PUT',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const body: { title?: unknown } | null = await c.req.json().catch(() => null);
        const title = typeof body?.title === 'string' ? normalizeSessionTitle(body.title) : null;
        if (!title) return c.json({ error: 'Enter a title for the session.' }, 400);
        const sessionId = c.req.param('sessionId');
        const match = await resolveSession(options.sourceControls, sessionId);
        const row = match?.session;
        // Only the owner may rename; everyone else gets the same 404 as a missing session.
        if (!match || !row || row.orgId !== resolved.tenant.orgId || row.userId !== resolved.tenant.userId) {
          return c.json({ error: 'Session not found' }, 404);
        }
        if (!options.controller || !options.renameThread) {
          return c.json({ error: 'Renaming sessions is not available on this server.' }, 503);
        }
        // A session id is chosen by its creator, so threads found only because their resource
        // matches it may be someone else's. Only the session's own thread, or one stamped with
        // its id, takes a typed title.
        const threads = (await listFactorySessionThreads(options.controller, row, options.workItems)).filter(
          candidate => candidate.id === sessionId || candidate.metadata?.factorySessionId === sessionId,
        );
        const thread = threads.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
        // The first reply names a new conversation, which would replace a title set before it.
        if (!thread) return c.json({ error: 'This session has no conversation to name yet.' }, 409);
        const renameThread = options.renameThread;
        const renamed = await nameSession.rename(sessionId, async () => {
          // Waiting behind an earlier title write can outlast the owner check above.
          const current = await match.sourceControl.sessions.getBySessionId(sessionId);
          if (current?.userId !== resolved.tenant.userId) return false;
          // The thread goes first: its pin is what keeps the next automatic title off the row.
          await renameThread({ threadId: thread.id, title });
          await match.sourceControl.sessions.rename({ sessionId, title });
          return true;
        });
        if (!renamed) return c.json({ error: 'Session not found' }, 404);
        return c.json({ title });
      },
    }),
    registerApiRoute('/web/user-sessions/:sessionId/title', {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        const resolved = await resolveOrgTenant(loose(c), options.auth);
        if ('response' in resolved) return resolved.response;
        const sessionId = c.req.param('sessionId');
        const match = await resolveSession(options.sourceControls, sessionId);
        const row = match?.session;
        if (!match || !row || row.orgId !== resolved.tenant.orgId || row.userId !== resolved.tenant.userId) {
          return c.json({ error: 'Session not found' }, 404);
        }
        if (!options.controller) return c.json({ error: 'Sessions are not available on this server.' }, 503);
        const threads = await listFactorySessionThreads(options.controller, row, options.workItems);
        const thread = threads.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
        if (!thread) return c.json({ error: 'This session has no conversation to name yet.' }, 409);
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
          if (!title) return c.json({ error: 'The model returned an empty title. Try again.' }, 502);
          return c.json({ title });
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      },
    }),
  ];
}
