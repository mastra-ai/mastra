import {
  CREATE_CHANGE_REQUEST_TOOL,
  HAND_OFF_CHANGE_REQUEST_TOOL,
  isPullRequestCard,
  legacyGithubWorkItemBranch,
  mergeRequestNumberFromBranch,
  workItemBranch,
  workItemBranchSource,
} from '@internal/factory-contract';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import type { WorkspaceSandbox } from '@mastra/core/workspace';

import { z } from 'zod';
import { getFactoryAuthOrgId, getFactoryAuthUserFromContext, getFactoryAuthUserId } from '../auth.js';
import { boardForWorkItem } from '../boards/semantics.js';
import type { IntegrationConnection } from '../capabilities/connection.js';
import type { CommitCheck, CommitCheckStatus, PullRequest, VersionControl } from '../capabilities/version-control.js';
import type { IntegrationTools } from '../integrations/base.js';
import {
  ensureLocalBranch,
  isCheckoutOf,
  isValidGitRef,
  pushExistingRepositoryHead,
  pushRepositoryBranch,
  refreshMergeRequestCheckout,
} from '../integrations/github/sandbox.js';
import { reviewAssetsBaseUrl } from '../review-assets.js';
import { layOutReview } from '../review-layout.js';
import { MERGE_RISK_LEVELS, mergeRiskSchema } from '../review-merge-risk.js';
import { normalizedVerdictLine, opensLaidOut, REVIEW_EXIT_OUTCOMES, reviewVerdict } from '../review-verdict.js';
import { findSessionRunBinding } from '../rules/binding-context.js';
import { exitOutcome, exitRefused } from '../rules/exit-result.js';
import type { ExecutableSandbox } from '../sandbox/materialization.js';
import { resolveSessionWorkdir } from '../sandbox/session-sandbox.js';
import type { AuditAgentEmitter } from '../storage/domains/audit/domain.js';
import type { IntakeStorage } from '../storage/domains/intake/base.js';
import { isFactoryPrincipalId } from '../storage/domains/projects/base.js';
import type {
  ProjectRepository,
  SourceControlRepository,
  SourceControlSession,
  SourceControlStorageHandle,
} from '../storage/domains/source-control/base.js';
import type { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { environmentSlugs, findEnvironmentRepository, resolveSessionRepositories } from './environment-repositories.js';
import { updateSessionEnvironmentRepository } from './environment-state-processor.js';
import { slackPullRequestRequester, pullRequestAssigneeUserId } from './pull-request-assignees.js';
import type { ChangeTarget } from './self-review-gate.js';
import { isPerson, resolveWorkItemHumanUserId } from './work-item-human.js';
import { resolveWorkItemRepository } from './work-item-repository.js';

type RepositorySessionState = {
  factoryProjectId?: string;
  projectRepositoryId?: string;
};

export interface SourceControlToolProvider {
  id: string;
  storage: SourceControlStorageHandle;
  versionControl: VersionControl;
}

interface SessionTarget {
  context: AgentControllerRequestContext<RepositorySessionState>;
  provider: SourceControlToolProvider;
  session: SourceControlSession;
  projectRepository: ProjectRepository;
  repository: SourceControlRepository;
  orgId: string;
  userId: string;
  factoryProjectId: string;
  /** True when this is the session's own repository. */
  ownRepository: boolean;
}

type ReviewEvent = 'approve' | 'request-changes' | 'comment';

const VERDICT_LINE = /^verdict: ?(approve|request changes|changes requested)\b/;

/** Returns why a review's leading `Verdict:` line contradicts the submitted event, if it does. */
export function verdictEventMismatch(event: ReviewEvent, body: string | undefined): string | undefined {
  const match = VERDICT_LINE.exec(normalizedVerdictLine(body) ?? '');
  if (!match) return undefined;
  const verdict = match[1] === 'approve' ? 'approve' : 'request changes';
  // GitLab has no request-changes state, so a blocking verdict is published as a comment review.
  const allowed: ReviewEvent[] = verdict === 'approve' ? ['approve'] : ['request-changes', 'comment'];
  if (allowed.includes(event)) return undefined;
  return `Review body opens with "Verdict: ${verdict}" but event is "${event}". Nothing was posted. Use event ${allowed
    .map(e => `"${e}"`)
    .join(' or ')} for this body, or regenerate the body for the verdict you intend.`;
}

const REVIEWED_HEAD_LINE = /^[\s*_>-]*reviewed head[*_]*:[*_]*\s*(.*)$/gim;
const FULL_SHA = /^`?([0-9a-f]{40}|[0-9a-f]{64})`?(?:\s|$)/i;

/**
 * Returns the full SHA named by the body's `Reviewed head:` lines, `null` when any line is malformed or the lines
 * disagree, or `undefined` when absent.
 */
export function reviewedHeadFromBody(body: string | undefined): string | null | undefined {
  const shas = new Set(
    [...(body ?? '').matchAll(REVIEWED_HEAD_LINE)].map(
      line => FULL_SHA.exec(line[1]!.trim())?.[1]?.toLowerCase() ?? null,
    ),
  );
  if (shas.size === 0) return undefined;
  if (shas.size > 1) return null;
  return [...shas][0];
}

/** GitHub refuses approve and request-changes reviews from the change request's own author with a 422. */
function isOwnChangeRequestRejection(err: unknown): boolean {
  const { status, message } = (err ?? {}) as { status?: unknown; message?: unknown };
  return (
    status === 422 &&
    typeof message === 'string' &&
    /can ?not (?:approve|request changes on) your own pull request/i.test(message)
  );
}

export const OWN_CHANGE_REQUEST_WARNING =
  '> ⚠️ **Factory misconfiguration:** the review token is the PR author, so GitHub cannot record this verdict as a review or count it toward branch protection. Configure a separate reviewer token for Factory reviews.';

/**
 * Puts the misconfiguration warning after the verdict and `Reviewed head:` lines, which must stay
 * first. A comment carries no review state, so a body that names no verdict gets one.
 */
function withOwnChangeRequestWarning(body: string | undefined, verdict: 'approve' | 'request-changes'): string {
  const lines = (body ?? '').split('\n');
  if (!VERDICT_LINE.test(normalizedVerdictLine(body) ?? '')) {
    lines.unshift(verdict === 'approve' ? '## Verdict: approve' : '## Verdict: request changes');
  }
  let at = lines.findIndex(line => line.trim().length > 0) + 1;
  if (/^\s*reviewed head:/i.test(lines[at] ?? '')) at++;
  lines.splice(at, 0, OWN_CHANGE_REQUEST_WARNING);
  return lines.join('\n');
}

function authIdentity(requestContext: RequestContext) {
  const user = getFactoryAuthUserFromContext(requestContext);
  return { orgId: getFactoryAuthOrgId(user), userId: getFactoryAuthUserId(user) };
}

async function resolveProviderSession(
  sessionId: string,
  providers: readonly SourceControlToolProvider[],
): Promise<{ provider: SourceControlToolProvider; session: SourceControlSession }> {
  const matches = (
    await Promise.all(
      providers.map(async provider => ({
        provider,
        session: await provider.storage.sessions.getBySessionId(sessionId),
      })),
    )
  ).filter(
    (match): match is { provider: SourceControlToolProvider; session: SourceControlSession } => match.session !== null,
  );
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? 'The active session is not backed by a source-control repository.'
        : 'The active session is ambiguous across source-control providers.',
    );
  }
  return matches[0]!;
}

async function resolveSessionTarget(
  requestContext: RequestContext,
  providers: readonly SourceControlToolProvider[],
  options: { repository?: string } = {},
): Promise<SessionTarget> {
  const context = requestContext.get('controller') as AgentControllerRequestContext<RepositorySessionState> | undefined;
  const { orgId, userId } = authIdentity(requestContext);
  if (!context?.sessionId || !orgId || !userId) {
    throw new Error('Source-control tools require an authenticated repository session.');
  }

  const { provider, session } = await resolveProviderSession(context.sessionId, providers);
  if (session.orgId !== orgId || (session.visibility === 'private' && session.userId !== userId)) {
    throw new Error('The active source-control session is not available to the authenticated user.');
  }
  const ownRepository = session.projectRepositoryId
    ? await provider.storage.projectRepositories.get({ orgId, id: session.projectRepositoryId })
    : null;
  if (!ownRepository) throw new Error('The active project repository was not found.');
  const state = context.getState();
  if (state.projectRepositoryId && state.projectRepositoryId !== ownRepository.id) {
    throw new Error('The active source-control session does not match its controller repository.');
  }
  const ownConnection = await provider.storage.connections.get({ orgId, id: ownRepository.connectionId });
  if (!ownConnection) throw new Error('The active source-control connection was not found.');
  if (state.factoryProjectId && state.factoryProjectId !== ownConnection.factoryProjectId) {
    throw new Error('The active source-control session does not match its Factory project.');
  }

  if (options.repository !== undefined) {
    const candidates = await resolveSessionRepositories({ sourceControl: provider.storage, session });
    const match = findEnvironmentRepository(candidates, options.repository);
    if (!match) {
      throw new Error(
        `Repository '${options.repository}' is not in this Factory's environment. Valid repositories: ${environmentSlugs(candidates).join(', ')}.`,
      );
    }
    return {
      context,
      provider,
      session,
      projectRepository: match.link,
      repository: match.repository,
      orgId,
      userId,
      factoryProjectId: ownConnection.factoryProjectId,
      ownRepository: match.link.id === ownRepository.id,
    };
  }

  const repository = await provider.storage.repositories.get({ orgId, id: ownRepository.repositoryId });
  if (!repository) throw new Error('The active source-control repository was not found.');
  return {
    context,
    provider,
    session,
    projectRepository: ownRepository,
    repository,
    orgId,
    userId,
    factoryProjectId: ownConnection.factoryProjectId,
    ownRepository: true,
  };
}

/**
 * The slugs a session may target and the one it is filed under, for the tool
 * descriptions. `undefined` when the session cannot be resolved; the tools
 * then describe the default without naming it.
 */
async function describeSessionRepositories(
  match: { provider: SourceControlToolProvider; session: SourceControlSession } | undefined,
): Promise<{ slugs: string[]; own: string | undefined } | undefined> {
  if (!match) return undefined;
  const { provider, session } = match;
  try {
    const repositories = await resolveSessionRepositories({ sourceControl: provider.storage, session });
    const own = repositories.find(candidate => candidate.link.id === session.projectRepositoryId);
    return { slugs: environmentSlugs(repositories), own: own?.repository.slug };
  } catch {
    return undefined;
  }
}

function repositoryArgumentDescription(described: { slugs: string[]; own: string | undefined } | undefined): string {
  if (!described || described.slugs.length === 0) {
    return "Optional `repository` (owner/name) selects another repository of this Factory's environment; defaults to this session's repository.";
  }
  const fallback = described.own ? `${described.own}, this session's repository` : "this session's repository";
  return `Optional \`repository\` (owner/name) selects one of this Factory's environment repositories: ${described.slugs.join(', ')}. Defaults to ${fallback}.`;
}

function changeRequestId(value: string | number): string {
  return String(value);
}

function executableSandbox(value: unknown): WorkspaceSandbox & ExecutableSandbox {
  const sandbox = value as Partial<ExecutableSandbox> | undefined;
  if (!sandbox?.executeCommand) throw new Error('The active Factory workspace has no executable sandbox.');
  return sandbox as WorkspaceSandbox & ExecutableSandbox;
}

async function emitAgentAudit(
  audit: AuditAgentEmitter,
  requestContext: RequestContext,
  input: Parameters<AuditAgentEmitter['emitAgent']>[0]['input'],
): Promise<void> {
  try {
    await audit.emitAgent({ requestContext, input });
  } catch (error) {
    console.warn('[Audit] Failed to record brokered source-control action', {
      action: input.action,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function changeTarget(target: SessionTarget): ChangeTarget {
  return { slug: target.repository.slug, ownRepository: target.ownRepository };
}

const repositorySchema = z.object({ repository: z.string().trim().min(1).optional() });
const changeRequestSchema = repositorySchema.extend({
  changeRequestId: z.union([z.string().trim().min(1), z.number().int().positive()]),
});

/**
 * The person behind the session's card run. A Factory-scoped stage session runs
 * as the Factory principal, so its GitHub writes are credited to this person.
 */
async function sessionWorkItem(
  requestContext: RequestContext,
  workItems: Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'get'> | undefined,
) {
  if (!workItems) return undefined;
  try {
    const binding = await findSessionRunBinding(requestContext, workItems);
    if (!binding) return undefined;
    const item = await workItems.get({ orgId: binding.orgId, id: binding.workItemId });
    return item?.factoryProjectId === binding.factoryProjectId ? item : undefined;
  } catch {
    return undefined;
  }
}

/** The card's person, who stands in for the Factory principal a stage session runs as. */
async function sessionWorkItemHumanUserId(
  requestContext: RequestContext,
  workItems: Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'get'> | undefined,
): Promise<string | undefined> {
  const item = await sessionWorkItem(requestContext, workItems);
  return item ? resolveWorkItemHumanUserId(item) : undefined;
}

export async function createSourceControlTools({
  requestContext,
  providers,
  audit,
  workItems,
  intake,
  workItem,
}: {
  requestContext: RequestContext;
  providers: readonly SourceControlToolProvider[];
  audit: AuditAgentEmitter;
  workItems?: Pick<
    WorkItemsStorage,
    'findActiveRunBindingByThread' | 'get' | 'getForProject' | 'listSessionSubscriptions'
  >;
  intake?: Pick<IntakeStorage, 'getConfig'>;
  /** The session's card, when it is bound to one. */
  workItem?: {
    /**
     * Why the card's phase refuses `tool` for `target`; `undefined` when the call may go ahead
     * (the phase grants it, another repository than the card's, or its change request is already open).
     */
    phaseToolRefusal(tool: string, target: ChangeTarget): Promise<string | undefined>;
    /** Records `target` as the card's repository when the card names none. */
    recordRepository(sourceControl: SourceControlStorageHandle, target: ChangeTarget): Promise<void>;
    /** Records this run's context as the author of the card's change request, when `target` is the card's repository. */
    recordChangeRequestAuthor(target: ChangeTarget): Promise<void>;
    /**
     * The connection a brokered review must be authored with, resolved for the
     * session at call time. Only GitHub consults it: a verdict posted in an
     * active Review session must come from the configured reviewer credential,
     * while a missing binding or credential returns `undefined` and the review
     * goes out as the App. A binding or credential lookup that fails throws, so
     * a review is never silently published as the wrong identity.
     */
    reviewConnection?(input: { providerId: string; orgId: string }): Promise<IntegrationConnection | undefined>;
    /** The change request the session's Review run is bound to, in the session's own repository; `undefined` outside one. */
    reviewedChangeRequestId?(): Promise<string | undefined>;
  };
}): Promise<IntegrationTools> {
  if (!requestContext || typeof (requestContext as { get?: unknown }).get !== 'function') return {};
  const controller = requestContext.get('controller') as
    | AgentControllerRequestContext<RepositorySessionState>
    | undefined;
  const identity = authIdentity(requestContext);
  if (!controller?.sessionId || !identity.orgId || !identity.userId || providers.length === 0) return {};

  // Resolved once for the tool descriptions and to decide which tools to offer;
  // execute re-resolves, so a failure here only drops the descriptions' detail.
  const sessionMatch = await resolveProviderSession(controller.sessionId, providers).catch(() => undefined);
  const repositoryArgument = repositoryArgumentDescription(await describeSessionRepositories(sessionMatch));
  const item = await sessionWorkItem(requestContext, workItems);
  const factoryScoped = isFactoryPrincipalId(identity.userId);
  const human = factoryScoped && item ? resolveWorkItemHumanUserId(item) : undefined;
  const onBehalfOf = <T extends string | undefined>(userId: T): string | T =>
    isFactoryPrincipalId(userId) ? (human ?? userId) : userId;
  // Every session assigns the card's creator; a Factory-scoped stage session
  // also assigns the card's person, who it credits in place of the principal.
  const cardAssigneeUserIds = factoryScoped
    ? [...new Set([...(human ? [human] : []), ...(item && isPerson(item.createdBy) ? [item.createdBy] : [])])]
    : item
      ? [item.createdBy]
      : [];
  const requester = slackPullRequestRequester(requestContext);
  const guidanceUsers = [...new Set([...(requester ? [requester.userId] : []), ...cardAssigneeUserIds])];
  const logins =
    guidanceUsers.length && sessionMatch?.provider.versionControl.getPullRequestAssigneeLogins
      ? await sessionMatch.provider.versionControl
          .getPullRequestAssigneeLogins({ orgId: identity.orgId, userIds: guidanceUsers })
          .catch(() => [])
      : [];
  const assignmentGuidance = logins.length
    ? ' Verified linked GitHub participants: ' +
      logins.join(', ') +
      '. When using gh pr create, include --assignee ' +
      logins.join(',') +
      '; for an existing PR add these assignees without removing others. Do not infer other accounts from names.'
    : '';
  // Checkout refresh only works in a GitLab merge-request review session.
  const offersCheckoutRefresh =
    sessionMatch?.provider.id === 'gitlab' && mergeRequestNumberFromBranch(sessionMatch.session.branch) !== undefined;
  const withTarget = (options?: { repository?: string }) => resolveSessionTarget(requestContext, providers, options);
  const targetFor = (input: { repository?: string }) =>
    withTarget(input.repository !== undefined ? { repository: input.repository } : undefined);
  const reference = async (target: SessionTarget) => ({
    ...(await target.provider.versionControl.getRepositoryTarget({
      orgId: target.orgId,
      repositoryId: target.repository.id,
    })),
    actingUserId: onBehalfOf(target.userId),
  });

  const resolveWorkItemPush = async (target: SessionTarget, workItemId: string) => {
    const { orgId, factoryProjectId, provider, session, repository, projectRepository } = target;
    if (!workItems || provider.id !== 'github') {
      throw new Error('Pushing to a work item requires a GitHub-backed Factory with work items enabled.');
    }
    const scope = { orgId, factoryProjectId };
    const subscriptions = await workItems.listSessionSubscriptions({ ...scope, sessionId: session.sessionId });
    if (!subscriptions.some(subscription => subscription.workItemId === workItemId)) {
      throw new Error('This session does not follow that work item.');
    }
    const item = await workItems.getForProject(orgId, factoryProjectId, workItemId);
    const source = workItemBranchSource(item?.externalSource);
    if (!item || boardForWorkItem(item) !== 'work' || isPullRequestCard({ source })) {
      throw new Error('The followed card is not a Work item that owns a pull request.');
    }
    const intakeConfig = await intake?.getConfig({ orgId, integrationIds: ['linear'] });
    const link = await resolveWorkItemRepository({
      ...scope,
      sourceControl: provider.storage,
      item,
      linearRepositoryMap: intakeConfig?.linear?.repositoryByLinearProject,
    });
    if (link.status !== 'resolved' || link.projectRepositoryId !== projectRepository.id) {
      throw new Error('The work item does not resolve to the selected repository.');
    }
    const number = item.metadata?.openPullRequestNumber;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
      throw new Error('The work item has no recorded open pull request.');
    }
    const pr = await provider.versionControl.getPullRequest({
      ...(await reference(target)),
      pullRequestId: String(number),
    });
    if (!pr || pr.state !== 'open' || pr.merged || pr.headRepositoryExternalId !== repository.externalId) {
      throw new Error('The work item has no open pull request with a head in the selected repository.');
    }
    const branch = workItemBranch({ id: item.id, source, metadata: item.workItem.metadata });
    const legacy = pr.headBranch === legacyGithubWorkItemBranch(branch) && item.sessions.work?.branch === pr.headBranch;
    if ((pr.headBranch !== branch && !legacy) || !isValidGitRef(pr.headBranch) || !/^[0-9a-f]{40}$/.test(pr.headSha)) {
      throw new Error('The pull request head does not match the work item branch.');
    }
    return { branch: pr.headBranch, expectedHead: pr.headSha };
  };

  // Gated by `offersCheckoutRefresh`; execute still checks the binding it resolves at call time.
  const createRefreshCheckoutTool = () =>
    createTool({
      id: 'source_control_refresh_change_request_checkout',
      description:
        'Refresh the active GitLab review session checkout to its current MR head. The MR, repository, branch, and credential are resolved server-side; no provider credentials enter the agent workspace.',
      inputSchema: z.object({}),
      execute: async (_input, { workspace }) => {
        const target = await withTarget();
        const mergeRequestNumber = mergeRequestNumberFromBranch(target.session.branch);
        if (target.provider.id !== 'gitlab' || mergeRequestNumber === undefined) {
          throw new Error('Checkout refresh is only available in a bound GitLab merge-request review session.');
        }
        const ref = await reference(target);
        const mergeRequest = await target.provider.versionControl.getPullRequest({
          ...ref,
          pullRequestId: String(mergeRequestNumber),
        });
        if (!mergeRequest || mergeRequest.state !== 'open' || mergeRequest.merged) {
          throw new Error('The bound GitLab merge request is no longer open.');
        }
        const sandbox = executableSandbox(workspace?.sandbox);
        const workdir = await resolveSessionWorkdir(target.session.id, sandbox, target.repository.slug);
        const access = await target.provider.versionControl.getRepositoryAccess({
          orgId: target.orgId,
          repositoryId: target.repository.id,
        });
        return refreshMergeRequestCheckout(sandbox, workdir, {
          branch: target.session.branch,
          mergeRequestNumber,
          expectedHeadSha: mergeRequest.headSha,
          access,
        });
      },
    });

  /**
   * Open the session branch's change request for `tool`, the tool the session called: the opening rules
   * (card repository, self-review) apply to both, and each is checked against its own grant.
   */
  const openChangeRequest = async (
    tool: typeof CREATE_CHANGE_REQUEST_TOOL | typeof HAND_OFF_CHANGE_REQUEST_TOOL,
    target: SessionTarget,
    input: { title: string; body?: string; draft?: boolean; headSha?: string },
  ) => {
    const refusal = await workItem?.phaseToolRefusal(tool, changeTarget(target));
    if (refusal) throw new Error(refusal);
    const baseBranch = target.ownRepository
      ? target.session.baseBranch
      : (target.projectRepository.branch ?? target.repository.defaultBranch);
    const created = await target.provider.versionControl.createPullRequest({
      ...(await reference(target)),
      assigneeUserId: onBehalfOf(pullRequestAssigneeUserId(requestContext)),
      ...(cardAssigneeUserIds.length ? { additionalAssigneeUserIds: cardAssigneeUserIds } : {}),
      title: input.title,
      ...(input.body !== undefined ? { body: input.body } : {}),
      baseBranch,
      headBranch: target.session.branch,
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    });
    // Another push can land between the review and the open; never leave a request open at a commit nobody reviewed.
    if (input.headSha && created.headSha.toLowerCase() !== input.headSha.toLowerCase()) {
      await target.provider.versionControl.closePullRequest({
        ...(await reference(target)),
        pullRequestId: created.id,
      });
      throw new Error(
        `The change request was to open at ${input.headSha.toLowerCase()}, but the pushed branch is at ${created.headSha}; it was closed. Push the reviewed commit, or review the new one.`,
      );
    }
    await target.provider.storage.sessionRepositories.upsert({
      sessionId: target.session.sessionId,
      projectRepositoryId: target.projectRepository.id,
      // Opening a change request pushes nothing: an existing row keeps its
      // `pushedAt`; the branch only seeds a row no push wrote yet.
      fallbackBranch: target.session.branch,
      changeRequestId: changeRequestId(created.id),
      changeRequestUrl: created.url,
    });
    updateSessionEnvironmentRepository(target.session.sessionId, target.repository.slug, {
      changeRequestUrl: created.url,
    });
    // The change request exists now: a failed card write must not report it as not opened.
    try {
      await workItem?.recordRepository(target.provider.storage, changeTarget(target));
      await workItem?.recordChangeRequestAuthor(changeTarget(target));
    } catch (error) {
      console.warn('[Factory] Opened a change request but could not record it on the card', {
        url: created.url,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await emitAgentAudit(audit, requestContext, {
      action: 'factory.agent.pr_opened',
      targets: [
        { type: 'pull_request', id: created.url },
        { type: 'repository', id: target.repository.slug },
      ],
      metadata: { url: created.url, provider: target.provider.id, repository: target.repository.slug },
    });
    return created;
  };

  /**
   * The open change request from the session branch of this repository, if there is one. A recorded one is
   * checked first; otherwise every open one is listed, and a lookup that can't rule one out fails rather than
   * open a second.
   */
  const openChangeRequestFor = async (target: SessionTarget) => {
    const ref = await reference(target);
    const isOurs = (pr: PullRequest | null): pr is PullRequest =>
      !!pr &&
      pr.state === 'open' &&
      !pr.merged &&
      pr.headBranch === target.session.branch &&
      // A request whose source repository the provider doesn't name could be a fork's.
      pr.headRepositoryExternalId === target.repository.externalId;
    const rows = await target.provider.storage.sessionRepositories.listBySession({
      sessionId: target.session.sessionId,
    });
    const recorded = rows.find(row => row.projectRepositoryId === target.projectRepository.id)?.changeRequestId;
    if (recorded) {
      const pr = await target.provider.versionControl.getPullRequest({ ...ref, pullRequestId: recorded });
      if (isOurs(pr)) return pr;
    }
    const found: PullRequest[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { pullRequests, nextCursor } = await target.provider.versionControl.listPullRequests({
        ...ref,
        state: 'open',
        includeDrafts: true,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      // Offset pages shift as requests update, so one request can show up on two pages.
      for (const pr of pullRequests.filter(isOurs)) if (!found.some(seen => seen.id === pr.id)) found.push(pr);
      if (!nextCursor) {
        if (found.length > 1) {
          throw new Error(
            `${found.length} open change requests come from ${target.session.branch} (${found.map(pr => pr.url).join(', ')}); close the extra ones, then hand off again.`,
          );
        }
        if (!found[0]) return undefined;
        // A page can show a request as it was before a push; the head check needs it as it is now.
        const current = await target.provider.versionControl.getPullRequest({ ...ref, pullRequestId: found[0].id });
        return isOurs(current) ? current : undefined;
      }
      cursor = nextCursor;
    }
    throw new Error(
      `${target.repository.slug} has more open change requests than Factory checks, so it can't tell whether one comes from ${target.session.branch}; ask the person which change request to update.`,
    );
  };

  return {
    ...(offersCheckoutRefresh ? { source_control_refresh_change_request_checkout: createRefreshCheckoutTool() } : {}),
    source_control_push_branch: createTool({
      id: 'source_control_push_branch',
      description: `Push the active Factory session branch to its connected source-control provider. Credentials are resolved and scrubbed server-side; this tool takes no token, remote, or branch arguments. Pass the UUID of a Work card this session follows as workItem to fast-forward its existing same-repository GitHub PR instead. Returns the pushed \`commit\`; \`upToDate: true\` means the remote already had it and nothing new was pushed, so check that commit is the one you meant to push. Commit before pushing, not in parallel with it. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({ workItem: z.string().uuid().optional() }),
      execute: async (input, { workspace }) => {
        const target = await targetFor(input);
        const destination = input.workItem ? await resolveWorkItemPush(target, input.workItem) : undefined;
        const sandbox = executableSandbox(workspace?.sandbox);
        const workdir = await resolveSessionWorkdir(target.session.id, sandbox, target.repository.slug);
        const access = await target.provider.versionControl.getRepositoryAccess({
          orgId: target.orgId,
          repositoryId: target.repository.id,
        });
        // Another environment repository's directory may not be its checkout:
        // a boot skips a link whose directory name collides with another's, and
        // a session that booted single-repository has no siblings at all.
        if ((destination || !target.ownRepository) && !(await isCheckoutOf(sandbox, workdir, access.cloneUrl))) {
          throw new Error(`There is no checkout of ${target.repository.slug} in this session.`);
        }
        if (destination) {
          const { branch, expectedHead } = destination;
          const { commit, upToDate } = await pushExistingRepositoryHead(sandbox, workdir, {
            branch,
            expectedHead,
            access,
          });
          await emitAgentAudit(audit, requestContext, {
            action: 'factory.agent.push',
            targets: [{ type: 'repository', id: target.repository.slug }],
            metadata: {
              branch,
              commit,
              upToDate,
              workItemId: input.workItem,
              provider: target.provider.id,
              repository: target.repository.slug,
            },
          });
          return {
            pushed: true,
            branch,
            repository: target.repository.slug,
            workItemId: input.workItem,
            commit,
            upToDate,
          };
        }
        const branch = target.session.branch;
        // Materialize the session branch at the active HEAD without discarding
        // session-only commits, so the push includes the agent's current work.
        await ensureLocalBranch(sandbox, workdir, branch);
        const { commit, upToDate } = await pushRepositoryBranch(
          sandbox,
          workdir,
          branch,
          access,
          target.repository.slug,
        );
        await target.provider.storage.sessionRepositories.upsert({
          sessionId: target.session.sessionId,
          projectRepositoryId: target.projectRepository.id,
          branch,
        });
        updateSessionEnvironmentRepository(target.session.sessionId, target.repository.slug, { branch });
        await workItem?.recordRepository(target.provider.storage, changeTarget(target));
        await workItem?.recordChangeRequestAuthor(changeTarget(target));
        await emitAgentAudit(audit, requestContext, {
          action: 'factory.agent.push',
          targets: [{ type: 'repository', id: target.repository.slug }],
          metadata: { branch, provider: target.provider.id, repository: target.repository.slug },
        });
        return { pushed: true, branch, repository: target.repository.slug, commit, upToDate };
      },
    }),
    source_control_get_change_request: createTool({
      id: 'source_control_get_change_request',
      description: `Read a pull request or merge request in the active Factory repository by its numeric repository-local ID. ${repositoryArgument}`,
      inputSchema: changeRequestSchema,
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.getPullRequest({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
        });
      },
    }),
    source_control_list_change_request_reviews: createTool({
      id: 'source_control_list_change_request_reviews',
      description: `List submitted reviews and approvals on a pull request or merge request in the active repository. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({ cursor: z.string().trim().min(1).optional() }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.listReviews({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        });
      },
    }),
    source_control_create_change_request: createTool({
      id: 'source_control_create_change_request',
      description: `Open a pull request or merge request from the active Factory session branch into the repository's base branch (the session's persisted base branch in its own repository, the linked or default branch elsewhere). Push the branch with source_control_push_branch first. ${repositoryArgument}${assignmentGuidance}`,
      inputSchema: repositorySchema.extend({
        title: z.string().trim().min(1),
        body: z.string().optional(),
        draft: z.boolean().optional(),
        headSha: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
          .optional()
          .describe(
            'The full commit the change request must open at, such as the one you reviewed. If the pushed branch is elsewhere, the change request is closed and the call fails.',
          ),
      }),
      execute: async input => openChangeRequest(CREATE_CHANGE_REQUEST_TOOL, await targetFor(input), input),
    }),
    source_control_hand_off_change_request: createTool({
      id: HAND_OFF_CHANGE_REQUEST_TOOL,
      description: `Hand the pushed work to review. Opens the change request from the session branch when none is open, as source_control_create_change_request does; when one is already open, such as after review asked for changes, comments on it with your summary of what you changed and the head it is at. Push the branch with source_control_push_branch first. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({
        title: z.string().trim().min(1).describe('The change request title, used when it opens one.'),
        body: z.string().optional().describe('The change request description, used when it opens one.'),
        summary: z
          .string()
          .trim()
          .min(1)
          .describe(
            'What you changed and why, and the checks you ran: commented on an already-open change request, so a reviewer knows what to look at again.',
          ),
        draft: z.boolean().optional(),
        headSha: z
          .string()
          .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
          .describe('The full commit you pushed. The call fails when the change request is at another commit.'),
      }),
      execute: async input => {
        const target = await targetFor(input);
        const open = await openChangeRequestFor(target);
        if (!open) {
          const created = await openChangeRequest(HAND_OFF_CHANGE_REQUEST_TOOL, target, input);
          return {
            handedOff: 'opened' as const,
            url: created.url,
            changeRequestId: created.id,
            headSha: created.headSha,
          };
        }
        if (open.headSha.toLowerCase() !== input.headSha.toLowerCase()) {
          throw new Error(
            `The change request is at ${open.headSha}, not ${input.headSha.toLowerCase()}. Push your work, then hand it off again.`,
          );
        }
        // Record it, so a session that opened it before a failed write, or another session's, links it again.
        await target.provider.storage.sessionRepositories.upsert({
          sessionId: target.session.sessionId,
          projectRepositoryId: target.projectRepository.id,
          fallbackBranch: target.session.branch,
          changeRequestId: changeRequestId(open.id),
          changeRequestUrl: open.url,
        });
        updateSessionEnvironmentRepository(target.session.sessionId, target.repository.slug, {
          changeRequestUrl: open.url,
        });
        const comment = await target.provider.versionControl.createComment({
          ...(await reference(target)),
          pullRequestId: open.id,
          body: `Updated at ${open.headSha}.\n\n${input.summary}`,
        });
        return {
          handedOff: 'commented' as const,
          url: open.url,
          changeRequestId: open.id,
          headSha: open.headSha,
          commentUrl: comment.url,
        };
      },
    }),
    source_control_update_change_request: createTool({
      id: 'source_control_update_change_request',
      description: `Update the title, body, target branch, or open/closed state of a change request. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({
        title: z.string().trim().min(1).optional(),
        body: z.string().nullable().optional(),
        baseBranch: z.string().trim().min(1).optional(),
        state: z.enum(['open', 'closed']).optional(),
      }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.updatePullRequest({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
          ...(input.state !== undefined ? { state: input.state } : {}),
        });
      },
    }),
    source_control_comment_change_request: createTool({
      id: 'source_control_comment_change_request',
      description: `Add a top-level comment to a pull request or merge request in the active repository. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({ body: z.string().trim().min(1) }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.createComment({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          body: input.body,
        });
      },
    }),
    source_control_list_change_request_comments: createTool({
      id: 'source_control_list_change_request_comments',
      description: `List top-level comments on a pull request or merge request in the active repository. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({ cursor: z.string().trim().min(1).optional() }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.listComments({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        });
      },
    }),
    source_control_update_change_request_comment: createTool({
      id: 'source_control_update_change_request_comment',
      description: `Edit a top-level pull-request or merge-request comment in the active repository. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({ commentId: z.string().trim().min(1), body: z.string().trim().min(1) }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.updateComment({
          ...(await reference(target)),
          commentId: input.commentId,
          body: input.body,
        });
      },
    }),
    source_control_delete_change_request_comment: createTool({
      id: 'source_control_delete_change_request_comment',
      description: `Delete a top-level pull-request or merge-request comment in the active repository. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({ commentId: z.string().trim().min(1) }),
      execute: async input => {
        const target = await targetFor(input);
        await target.provider.versionControl.deleteComment({
          ...(await reference(target)),
          commentId: input.commentId,
        });
        return { deleted: true };
      },
    }),
    source_control_list_diff_comments: createTool({
      id: 'source_control_list_diff_comments',
      description: `List line-anchored review comments and discussion replies on a pull request or merge request in the active repository. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({ cursor: z.string().trim().min(1).optional() }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.listReviewComments({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        });
      },
    }),
    source_control_create_diff_comment: createTool({
      id: 'source_control_create_diff_comment',
      description: `Create a line-anchored review comment or reply to an existing diff discussion. Use replyToId alone for a reply; otherwise provide commitId, path, line, and side. ${repositoryArgument}`,
      // A root-level union is not representable as provider function parameters, which must be
      // an object schema, so both modes share one object shape and a refinement.
      inputSchema: changeRequestSchema
        .extend({
          body: z.string().trim().min(1),
          replyToId: z.string().trim().min(1).optional(),
          commitId: z.string().trim().min(1).optional(),
          path: z.string().trim().min(1).optional(),
          line: z.number().int().positive().optional(),
          side: z.enum(['left', 'right']).optional(),
          startLine: z.number().int().positive().optional(),
          startSide: z.enum(['left', 'right']).optional(),
        })
        .refine(
          input => {
            const anchorFields = [input.commitId, input.path, input.line, input.side];
            const anchor = anchorFields.every(field => field !== undefined);
            const reply = input.replyToId !== undefined;
            return (
              (reply ? anchorFields.every(field => field === undefined) : anchor) &&
              (input.startLine === undefined) === (input.startSide === undefined)
            );
          },
          {
            message:
              'Provide replyToId alone to reply to a diff thread, or commitId, path, line, and side to start one. startLine and startSide must be provided together.',
          },
        ),
      execute: async input => {
        const target = await targetFor(input);
        const base = {
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          body: input.body,
        };
        if (input.replyToId !== undefined) {
          return target.provider.versionControl.createReviewComment({ ...base, replyToId: input.replyToId });
        }
        if (
          input.commitId === undefined ||
          input.path === undefined ||
          input.line === undefined ||
          input.side === undefined
        ) {
          throw new Error('commitId, path, line, and side are required to start a new diff thread.');
        }
        return target.provider.versionControl.createReviewComment({
          ...base,
          commitId: input.commitId,
          path: input.path,
          line: input.line,
          side: input.side,
          ...(input.startLine !== undefined && input.startSide !== undefined
            ? { startLine: input.startLine, startSide: input.startSide }
            : {}),
        });
      },
    }),
    source_control_update_diff_comment: createTool({
      id: 'source_control_update_diff_comment',
      description: `Edit a line-anchored review comment or discussion reply in the active repository. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({ commentId: z.string().trim().min(1), body: z.string().trim().min(1) }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.updateReviewComment({
          ...(await reference(target)),
          commentId: input.commentId,
          body: input.body,
        });
      },
    }),
    source_control_delete_diff_comment: createTool({
      id: 'source_control_delete_diff_comment',
      description: `Delete a line-anchored review comment or discussion reply in the active repository. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({ commentId: z.string().trim().min(1) }),
      execute: async input => {
        const target = await targetFor(input);
        await target.provider.versionControl.deleteReviewComment({
          ...(await reference(target)),
          commentId: input.commentId,
        });
        return { deleted: true };
      },
    }),
    source_control_resolve_diff_thread: createTool({
      id: 'source_control_resolve_diff_thread',
      description: `Resolve or reopen the review thread containing a diff comment. Providers without resolvable threads return an explicit limitation. ${repositoryArgument}`,
      inputSchema: repositorySchema.extend({
        commentId: z.string().trim().min(1),
        resolved: z.boolean().default(true),
      }),
      execute: async input => {
        const target = await targetFor(input);
        const resolveReviewThread = target.provider.versionControl.resolveReviewThread;
        if (!resolveReviewThread) {
          throw new Error(`${target.provider.id} does not support resolving review threads.`);
        }
        await resolveReviewThread({
          ...(await reference(target)),
          commentId: input.commentId,
          resolved: input.resolved,
        });
        return { resolved: input.resolved };
      },
    }),
    source_control_review_change_request: createTool({
      id: 'source_control_review_change_request',
      description: `Submit an approve, request-changes, or comment review to a change request. Provider limitations are returned explicitly. Submit only findings you checked yourself against the change request's current diff: a side session's report is not a check. A review phase that ends with this tool reports the published verdict (the body's leading "Verdict:" line, else the event) as its outcome: approve, request-changes when Factory opened the change request, or author-changes when someone else did; a comment without a verdict reports nothing. Every verdict takes a mergeRisk: Factory lays out the published review with it, so the body never carries a risk line or a picture. ${repositoryArgument}`,
      inputSchema: changeRequestSchema
        .extend({
          event: z.enum(['approve', 'request-changes', 'comment']),
          body: z.string().optional(),
          commitId: z.string().trim().min(1).optional(),
          /** The verdict's one-sentence summary, recorded with the outcome. */
          reason: z.string().trim().min(1).max(1_000).optional(),
          /** How risky merging the change is; required with a verdict, which publishes it. */
          mergeRisk: mergeRiskSchema
            .optional()
            .describe(
              `Required with a verdict (approve, request-changes, or a comment whose body opens with a Verdict line): how risky merging this change is, judged on the change itself, not on the findings. Higher is safer: ${([5, 4, 3, 2, 1] as const).map(level => `${level} ${MERGE_RISK_LEVELS[level].label}`).join(', ')}. Factory adds it to the published review; never write it in the body.`,
            ),
        })
        .refine(input => input.event === 'approve' || Boolean(input.body?.trim()), {
          path: ['body'],
          message: 'request-changes and comment reviews require a body.',
        })
        .superRefine((input, ctx) => {
          const mismatch = verdictEventMismatch(input.event, input.body);
          if (mismatch) ctx.addIssue({ code: 'custom', path: ['body'], message: mismatch });
          if (opensLaidOut(input.body)) {
            ctx.addIssue({
              code: 'custom',
              path: ['body'],
              message:
                'This body is a review Factory already published. Nothing was posted. Write a new one that opens with "## Verdict: approve" or "## Verdict: request changes"; Factory adds the hidden lines and the pictures.',
            });
          }
          if (!input.mergeRisk && reviewVerdict(input.event, input.body)) {
            ctx.addIssue({
              code: 'custom',
              path: ['mergeRisk'],
              message:
                'A verdict needs mergeRisk: { level: 1-5, higher is safer, reason: one line }. Nothing was posted.',
            });
          }
          const reviewedHead = reviewedHeadFromBody(input.body);
          if (reviewedHead === null) {
            ctx.addIssue({
              code: 'custom',
              path: ['body'],
              message: 'Every "Reviewed head:" line must name the same full 40- or 64-character commit SHA.',
            });
          } else if (reviewedHead && input.commitId && input.commitId.toLowerCase() !== reviewedHead) {
            ctx.addIssue({
              code: 'custom',
              path: ['commitId'],
              message: `Review body says "Reviewed head: ${reviewedHead}" but commitId is ${input.commitId}. Nothing was posted. Re-review the current head and regenerate the body before publishing.`,
            });
          }
        }),
      execute: async input => {
        const target = await targetFor(input);
        const reviewedHead = reviewedHeadFromBody(input.body);
        const verdict = reviewVerdict(input.event, input.body);
        // A Review run's verdict ends the bound card's phase, so it may only land on the change
        // request that card is bound to.
        const bound = verdict ? await workItem?.reviewedChangeRequestId?.() : undefined;
        if (bound !== undefined && (!target.ownRepository || changeRequestId(input.changeRequestId) !== bound)) {
          throw new Error(
            `This Review is bound to change request ${bound} in ${target.repository.slug}; a verdict on ${target.ownRepository ? '' : `${target.repository.slug} `}${input.changeRequestId} would end it. Nothing was posted.`,
          );
        }
        // Read before posting: the head a verdict names, and who opened the change request, decide
        // whether anything is posted and which outcome it reports. A verdict is pinned to the head
        // read here, so a push before it posts can't attach it to a commit the outcome doesn't name.
        let pullRequest: PullRequest | null | undefined;
        if (reviewedHead || verdict) {
          pullRequest = await target.provider.versionControl.getPullRequest({
            ...(await reference(target)),
            pullRequestId: changeRequestId(input.changeRequestId),
          });
          if (!pullRequest) {
            throw new Error(`Change request ${input.changeRequestId} was not found; nothing was posted.`);
          }
        }
        if (reviewedHead && pullRequest) {
          if (pullRequest.headSha && pullRequest.headSha.toLowerCase() !== reviewedHead) {
            throw new Error(
              `Review body says "Reviewed head: ${reviewedHead}" but the current change-request head is ${pullRequest.headSha}. Nothing was posted. Re-review the current head and regenerate the body before publishing.`,
            );
          }
        } else if (verdict && input.commitId && pullRequest?.headSha) {
          if (pullRequest.headSha.toLowerCase() !== input.commitId.toLowerCase()) {
            throw new Error(
              `commitId is ${input.commitId} but the current change-request head is ${pullRequest.headSha}. Nothing was posted. Re-review the current head before publishing a verdict.`,
            );
          }
        }
        // GitHub only: an active Review session signs its verdict with the
        // configured reviewer credential, resolved after the head check so a
        // stale review never consults it. A throw here means the binding or
        // credential could not be resolved, and nothing is posted.
        const reviewConnection =
          target.provider.id === 'github' && workItem?.reviewConnection
            ? await workItem.reviewConnection({ providerId: target.provider.id, orgId: target.orgId })
            : undefined;
        const base = {
          ...(await reference(target)),
          ...(reviewConnection ? { connection: reviewConnection } : {}),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.commitId !== undefined
            ? { commitId: input.commitId }
            : reviewedHead
              ? { commitId: reviewedHead }
              : pullRequest?.headSha
                ? { commitId: pullRequest.headSha }
                : {}),
        };
        // Changes go back to Factory's builder only on a change request Factory opened; anyone
        // else's waits for its author.
        const outcome =
          verdict === 'approve'
            ? REVIEW_EXIT_OUTCOMES.approve
            : verdict === 'request-changes'
              ? pullRequest?.author &&
                (await target.provider.versionControl.isFactoryAuthor?.({
                  connection: base.connection,
                  login: pullRequest.author,
                }))
                ? REVIEW_EXIT_OUTCOMES.requestChanges
                : REVIEW_EXIT_OUTCOMES.authorChanges
              : undefined;
        const { mergeRisk } = input;
        // Only a verdict is laid out; the schema requires its merge risk.
        const published = (text: string | undefined) =>
          verdict && mergeRisk
            ? layOutReview({
                body: text,
                verdict,
                mergeRisk,
                reviewedHead: reviewedHead ?? undefined,
                provider: target.provider.id,
                assetsBaseUrl: reviewAssetsBaseUrl(process.env),
              })
            : text;
        const body = published(input.body);
        let review: Awaited<ReturnType<VersionControl['createReview']>>;
        let publishedAs: 'comment' | undefined;
        try {
          review =
            input.event === 'approve'
              ? await target.provider.versionControl.createReview({
                  ...base,
                  event: 'approve',
                  ...(body !== undefined ? { body } : {}),
                })
              : await target.provider.versionControl.createReview({ ...base, event: input.event, body: body! });
        } catch (err) {
          // The token posting is the change request's author (no separate reviewer token on
          // Factory's own pull request): the verdict still lands, as a comment review that says
          // why it can't count toward branch protection, and still ends the phase.
          if (input.event === 'comment' || !verdict || !isOwnChangeRequestRejection(err)) throw err;
          review = await target.provider.versionControl.createReview({
            ...base,
            event: 'comment',
            body: published(withOwnChangeRequestWarning(input.body, verdict))!,
          });
          publishedAs = 'comment';
        }
        // A phase that ends with this tool reads its result: the verdict's outcome ends the phase,
        // and a comment with no verdict leaves the review going.
        const headSha = base.commitId ?? pullRequest?.headSha;
        const findings = {
          reason: input.reason ?? (verdict === 'approve' ? 'Approved.' : verdict ? 'Changes requested.' : 'Commented.'),
          ...(headSha ? { headSha } : {}),
        };
        return {
          ...review,
          ...(publishedAs
            ? {
                publishedAs,
                note: 'GitHub refused this verdict as a review from the change request’s author, so it was posted as a comment that cannot count toward branch protection. Report the misconfiguration in your handoff.',
              }
            : {}),
          ...(outcome ? exitOutcome({ ...findings, outcome }) : exitRefused(findings)),
        };
      },
    }),
    source_control_request_reviewers: createTool({
      id: 'source_control_request_reviewers',
      description: `Request individual or team reviewers on a pull request or merge request. Provider limitations are returned explicitly. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({
        users: z.array(z.string().trim().min(1)).default([]),
        teams: z.array(z.string().trim().min(1)).default([]),
      }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.requestReviewers({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          users: input.users,
          teams: input.teams,
        });
      },
    }),
    source_control_merge_change_request: createTool({
      id: 'source_control_merge_change_request',
      description: `Merge a pull request or merge request using the requested provider-supported merge method. ${repositoryArgument}`,
      inputSchema: changeRequestSchema.extend({
        method: z.enum(['merge', 'squash', 'rebase']).optional(),
        commitTitle: z.string().optional(),
        commitMessage: z.string().optional(),
      }),
      execute: async input => {
        const target = await targetFor(input);
        return target.provider.versionControl.mergePullRequest({
          ...(await reference(target)),
          pullRequestId: changeRequestId(input.changeRequestId),
          ...(input.method !== undefined ? { method: input.method } : {}),
          ...(input.commitTitle !== undefined ? { commitTitle: input.commitTitle } : {}),
          ...(input.commitMessage !== undefined ? { commitMessage: input.commitMessage } : {}),
        });
      },
    }),
  };
}

/** The change request a Review run reviews, as `MastraFactory.reviewedChangeRequest()` returns it to an app tool. */
export interface ReviewedChangeRequest {
  /** Source-control integration id, such as `github` or `gitlab`. */
  provider: string;
  /** Repository slug, such as `acme/app`. */
  repository: string;
  /** The pull request or merge request number. */
  changeRequestId: string;
  /** The change request's head when it was read. */
  headSha: string;
  headBranch: string;
  /**
   * Publish a commit check on `headSha`. Refused, with nothing published, when
   * the change request is no longer open, `headSha` is not its current head, or
   * the provider cannot publish commit checks.
   */
  publishCommitCheck(input: PublishReviewedCommitCheckInput): Promise<CommitCheck>;
}

export interface PublishReviewedCommitCheckInput {
  /** Full commit SHA you tested. */
  headSha: string;
  /** Publishing again with the same name updates the check. */
  name: string;
  status: CommitCheckStatus;
  title: string;
  summary: string;
  details?: string;
}

/**
 * The change request the session's Review run is bound to, read from its
 * provider. `undefined` when the session is not a Review run bound to a
 * change request.
 */
export async function resolveReviewedChangeRequest({
  requestContext,
  providers,
  boundChangeRequestId,
  workItems,
}: {
  requestContext: RequestContext;
  providers: readonly SourceControlToolProvider[];
  boundChangeRequestId: () => Promise<string | undefined>;
  workItems?: Pick<WorkItemsStorage, 'findActiveRunBindingByThread' | 'get'>;
}): Promise<ReviewedChangeRequest | undefined> {
  const changeRequestId = await boundChangeRequestId();
  if (changeRequestId === undefined) return undefined;
  const target = await resolveSessionTarget(requestContext, providers);
  const ref = {
    ...(await target.provider.versionControl.getRepositoryTarget({
      orgId: target.orgId,
      repositoryId: target.repository.id,
    })),
    actingUserId: isFactoryPrincipalId(target.userId)
      ? ((await sessionWorkItemHumanUserId(requestContext, workItems)) ?? target.userId)
      : target.userId,
  };
  const read = async () => {
    const pullRequest = await target.provider.versionControl.getPullRequest({ ...ref, pullRequestId: changeRequestId });
    if (!pullRequest || pullRequest.state !== 'open') {
      throw new Error(`Change request ${changeRequestId} is not open; nothing was published.`);
    }
    return pullRequest;
  };
  const opened = await read();
  return {
    provider: target.provider.id,
    repository: target.repository.slug,
    changeRequestId,
    headSha: opened.headSha.toLowerCase(),
    headBranch: opened.headBranch,
    publishCommitCheck: async input => {
      const publish = target.provider.versionControl.publishCommitCheck;
      if (!publish) {
        throw new Error(`${target.provider.id} does not support publishing commit checks; nothing was published.`);
      }
      const current = await read();
      const headSha = input.headSha.toLowerCase();
      if (current.headSha.toLowerCase() !== headSha) {
        throw new Error(
          `headSha ${headSha} is not the current change-request head ${current.headSha}. Nothing was published.`,
        );
      }
      return publish({
        connection: ref.connection,
        sourceId: ref.sourceId,
        actingUserId: ref.actingUserId,
        headSha,
        ref: current.headBranch,
        name: input.name,
        status: input.status,
        title: input.title,
        summary: input.summary,
        ...(input.details !== undefined ? { details: input.details } : {}),
      });
    },
  };
}
