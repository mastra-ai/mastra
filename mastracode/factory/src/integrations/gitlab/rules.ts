import {
  authorTrusted,
  closeReason,
  listChange,
  pointedPullRequest,
  updateEventFacts,
} from '@internal/factory-contract';
import type {
  BoardEventFacts,
  FactoryGitLabEventName,
  FactoryGitLabRuleContext,
  FactoryPullRequestHome,
  FactoryRuleActor,
  FactoryRuleDecision,
  FactoryRuleIntakeTarget,
  FactorySignalActivityDecision,
} from '@internal/factory-contract';
import {
  boardEventHandlers,
  boardForWorkItem,
  pullRequestReviewPhase,
  eventBoardId,
  isTerminalWorkItem,
  cardOwnsBranch,
  newestOwnedOpenPullRequestNumber,
  pullRequestSources,
  intakeTarget,
  isPullRequestCard,
  sourceExternalId,
  trustedPullRequestSource,
  rulePhaseField,
  withPullRequestLoop,
  workingPullRequest,
} from '../../boards/index.js';
import type { BoardRegistry } from '../../boards/index.js';
import { OUTCOME_RECORDS_METADATA_KEY, settledOutcomeRecords } from '../../boards/phase-outcomes.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { ProjectBoardSource } from '../../boards/project-boards.js';
import {
  cardUpdateDecision,
  deploymentOwnsEvent,
  routeEventDecision,
  selectEventRule,
  withoutRouteEvent,
  withPullRequestTrust,
} from '../../rules/event-rules.js';
import type { NotRoutedLookup } from '../../rules/event-rules.js';
import { assertFactoryDecisionTarget, validateFactoryRuleDecisions } from '../../rules/validation.js';
import type { StoredBoardScope } from '../../storage/domains/boards/base.js';
import type { IntakeStorage } from '../../storage/domains/intake/base.js';
import type { IntakeDeliveries } from '../../storage/domains/intake/deliveries.js';
import type { FactoryProjectsStorage } from '../../storage/domains/projects/base.js';
import type {
  ExternalRepositoryProjectTarget,
  SourceControlStorageHandle,
} from '../../storage/domains/source-control/base.js';
import {
  FACTORY_PULL_REQUEST_RECONCILIATION_KEY,
  WorkItemUpdateConflictError,
} from '../../storage/domains/work-items/base.js';
import type { Card, WorkItemsStorage } from '../../storage/domains/work-items/base.js';
import type { IntegrationContext } from '../base.js';
import { closingIssueNumbers } from '../closing-references.js';
import { IntakeAcceptanceError } from '../intake-event.js';
import type { IntakeEvent, IntakeTarget } from '../intake-event.js';
import { recordPullRequestHead } from '../pull-request-head.js';
import type { GitLabEventRules } from './default-rules.js';
import {
  decodeIssueReference,
  encodeIssueReference,
  encodeSourceId,
  GITLAB_TRUSTED_ACCESS_LEVEL,
} from './integration.js';
import type { GitLabIntegrationBase } from './integration.js';
import type { ParsedGitLabWebhook } from './webhook.js';

const RULE_TIMEOUT_MS = 5_000;
const CARD_SYNC_USER_ID = 'factory-rule-dispatcher';

type IngressStatus = 'ignored' | 'committed' | 'replayed' | 'missing';

export interface GitLabIngressResult {
  status: IngressStatus;
  /**
   * Every Factory this delivery reaches has handled it for good: ingesting the same
   * delivery again would only replay. Sweeps use it to skip what they already listed.
   */
  settled?: boolean;
}

function settled(result: GitLabIngressResult): boolean {
  return result.settled ?? (result.status === 'committed' || result.status === 'replayed');
}

function combined(results: GitLabIngressResult[]): GitLabIngressResult {
  const all = results.length > 0 && results.every(settled);
  if (results.some(result => result.status === 'committed')) return { status: 'committed', settled: all };
  if (results.some(result => result.status === 'replayed')) return { status: 'replayed', settled: all };
  return { status: results[0]?.status ?? 'ignored', settled: all };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** GitLab sends `2024-01-02T03:04:05Z`, `2024-01-02 03:04:05 UTC` or `2024-01-02 03:04:05 +0000`. */
function timestamp(value: unknown): number | undefined {
  const text = string(value);
  if (!text) return undefined;
  const spaced = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) (?:UTC|([+-]\d{2}):?(\d{2}))$/.exec(text);
  const parsed = Date.parse(
    spaced ? `${spaced[1]}T${spaced[2]}${spaced[3] ? `${spaced[3]}:${spaced[4]}` : 'Z'}` : text,
  );
  return Number.isNaN(parsed) ? undefined : parsed;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function usernames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const username = string(object(entry)?.username);
    return username ? [username] : [];
  });
}

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (typeof entry === 'string') return entry ? [entry] : [];
    const title = string(object(entry)?.title) ?? string(object(entry)?.name);
    return title ? [title] : [];
  });
}

function labelColors(value: unknown): Record<string, string> {
  if (!Array.isArray(value)) return {};
  return Object.fromEntries(
    value.flatMap(entry => {
      const label = object(entry);
      const name = string(label?.title) ?? string(label?.name);
      const color = string(label?.color);
      return name && color ? [[name, color]] : [];
    }),
  );
}

/**
 * Points the card's session at a new comment on its issue, or at an edit to
 * the issue's title or description. Only pointers travel (who, where, a link).
 * An edited comment (a Note Hook with action `update`, GitLab 16.11+) is no new comment.
 * GitLab deliveries don't say whether Factory wrote the comment, so the
 * message waits in the session's notifications instead of waking it: a session
 * that comments must not wake itself.
 */
export function activitySignalFor(
  context: Pick<FactoryGitLabRuleContext, 'event' | 'item' | 'actor' | 'ingress' | 'repository' | 'issue' | 'note'>,
  delivery: { edited: boolean; noteEdited: boolean },
): FactorySignalActivityDecision | undefined {
  const event =
    context.event === 'issueCommented' && !delivery.noteEdited
      ? ('work_item.commented' as const)
      : context.event === 'issueUpdated' && delivery.edited
        ? ('work_item.edited' as const)
        : undefined;
  if (!event || !context.item || !context.issue) return undefined;
  if (context.actor.type !== 'gitlab' || context.actor.factoryAuthored) return undefined;
  return {
    type: 'signalActivity',
    idempotencyKey: `${context.ingress.id}:activity`,
    event,
    reference: `${context.repository.fullName}#${context.issue.number}`,
    url: (event === 'work_item.commented' ? context.note?.url : undefined) ?? context.issue.url,
    ...(context.actor.username ? { author: context.actor.username } : {}),
    authorTrusted: context.actor.trusted,
    idleBehavior: 'persist',
  };
}

/** The status change a GitLab delivery reports. GitLab gives no close reason, so every close is completed. */
export function boardEventFor(context: Pick<FactoryGitLabRuleContext, 'event'>): BoardEventFacts | undefined {
  switch (context.event) {
    case 'issueOpened':
      return { type: 'work_item.opened' };
    case 'issueReopened':
      return { type: 'work_item.reopened' };
    case 'issueClosed':
      return { type: 'work_item.closed', reason: closeReason(false) };
    default:
      return undefined;
  }
}

/**
 * The label or assignee change an issue or merge request update reports, from the hook's
 * `changes`: `work_item.updated` for an issue, `pull_request.updated` for a merge request, on its
 * own card or the issue card it is attached to. Other edits report nothing.
 */
export function updateEventFor(
  context: Pick<FactoryGitLabRuleContext, 'event' | 'item'>,
  changes: Record<string, unknown> | undefined,
): BoardEventFacts | undefined {
  if (!context.item || (context.event !== 'issueUpdated' && context.event !== 'mergeRequestUpdated')) return undefined;
  const type = context.event === 'mergeRequestUpdated' ? 'pull_request.updated' : 'work_item.updated';
  const labels = object(changes?.labels);
  const assignees = object(changes?.assignees);
  return updateEventFacts(type, {
    ...(labels ? { labels: listChange(labelNames(labels.previous), labelNames(labels.current)) } : {}),
    ...(assignees ? { assignees: listChange(usernames(assignees.previous), usernames(assignees.current)) } : {}),
  });
}

function eventName(parsed: ParsedGitLabWebhook): FactoryGitLabEventName | undefined {
  const attributes = object(parsed.payload.object_attributes);
  const action = string(attributes?.action)?.toLowerCase();
  if (parsed.event === 'Issue Hook') {
    if (action === 'open') return 'issueOpened';
    if (action === 'reopen') return 'issueReopened';
    if (action === 'close') return 'issueClosed';
    return 'issueUpdated';
  }
  if (parsed.event === 'Note Hook') {
    const noteableType = string(attributes?.noteable_type);
    if (noteableType === 'Issue') return 'issueCommented';
    if (noteableType === 'MergeRequest') return 'mergeRequestCommented';
    return;
  }
  if (parsed.event !== 'Merge Request Hook') return;
  if (action === 'open' || action === 'reopen') return 'mergeRequestOpened';
  if (action === 'merge') return 'mergeRequestMerged';
  if (action === 'close') return 'mergeRequestClosed';
  return 'mergeRequestUpdated';
}

/**
 * A card filed for an issue in a different GitLab project than `projectId` on `host`. Branch
 * names repeat across projects, so a card attributed elsewhere never owns this project's branch.
 * A card with no GitLab issue of its own can't be attributed, and isn't.
 */
function cardInOtherGitLabProject(item: Card, host: string, projectId: number): boolean {
  if (item.externalSource?.integrationId !== 'gitlab' || item.externalSource.type !== 'issue') return false;
  const reference = decodeIssueReference(item.externalSource.externalId);
  if (!reference) return false;
  return (
    reference.projectId !== String(projectId) ||
    (reference.host !== undefined && normalizeHost(reference.host) !== host)
  );
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function hostFromPayload(parsed: ParsedGitLabWebhook): string | undefined {
  const declaredHost = parsed.instanceHost ? normalizeHost(parsed.instanceHost) : undefined;
  const projectUrl = string(object(parsed.payload.project)?.web_url);
  if (!projectUrl) return declaredHost;
  try {
    const payloadHost = normalizeHost(new URL(projectUrl).host);
    if (declaredHost && declaredHost !== payloadHost) return undefined;
    return payloadHost;
  } catch {
    return undefined;
  }
}

/** Whether a card carries the merge request as a source attached to its issue, rather than as its own card. */
function carriesAttachedMergeRequest(item: Card, mergeRequestKey: string): boolean {
  return (
    item.externalSource?.type !== 'pull-request' &&
    pullRequestSources(item).some(
      source => source.integrationId === 'gitlab' && source.externalId === `pull-request:${mergeRequestKey}`,
    )
  );
}

export function mergeRequestSourceKey(host: string, projectId: number, mergeRequestIid: number): string {
  return `gitlab-pr:${Buffer.from(JSON.stringify({ version: 1, host, projectId, mergeRequestIid }), 'utf8').toString('base64url')}`;
}

async function withRuleTimeout<T>(promise: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('FACTORY_RULE_TIMEOUT')), RULE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

const MAX_STALE_RULE_ATTEMPTS = 3;

type CurrentProjection = { title: string; labels: string[]; assignees: string[]; updatedAt?: string };

export interface GitLabRulesIntegration {
  readWorkItem?: GitLabIntegrationBase['readWorkItem'];
  eventIntake?: (event: ParsedGitLabWebhook) => Promise<GitLabIngressResult>;
  readonly rules: GitLabEventRules;
  resolveActiveConnectionForHost?(storedConnectionId: string, host: string): Promise<string>;
  getProjectMemberAccessLevel(connectionId: string, projectId: string, username: string): Promise<number | undefined>;
  getWorkItemAuthorUsername(
    connectionId: string,
    projectId: string,
    kind: 'issue' | 'merge_request',
    iid: number,
  ): Promise<string | undefined>;
  /** The user the connection acts as on GitLab: Factory's own identity there. */
  getCurrentUsername?(connectionId: string): Promise<string | undefined>;
}

interface GitLabRulesOptions {
  gitlab: GitLabRulesIntegration;
  sourceControl: SourceControlStorageHandle;
  projects: FactoryProjectsStorage;
  storage: WorkItemsStorage;
  intake: IntakeStorage;
  configVersion: string;
  /** The code boards, or the per-project source so a project's stored boards run its cards. */
  boards: BoardRegistry | ProjectBoardSource;
  /**
   * Tells which items intake turned away (Not routed). A label or assignee change to one of them
   * runs intake again; without it, a change to an issue with no card does nothing.
   */
  notRouted?: NotRoutedLookup;
}

interface ProjectTarget {
  target: ExternalRepositoryProjectTarget;
  connectionIds: string[];
}

/**
 * Whether the delivery's merge request comes from someone with write access, or from Factory: its
 * own card's stamp, the stamp recorded when it joined the card, else its author's access now.
 */
/**
 * Whether the delivery's merge request is the one its card works on: the merge request's own card,
 * Factory's own, the one the card's session opened, or the linked one the card works on.
 */
export function gitlabMergeRequestWorking(context: Pick<FactoryGitLabRuleContext, 'mergeRequest' | 'item'>): boolean {
  const { mergeRequest, item } = context;
  if (!mergeRequest || !item) return false;
  if (isPullRequestCard(item) || mergeRequest.factoryAuthored) return true;
  if (pointedPullRequest(item) === mergeRequest.number) return true;
  const working = workingPullRequest(item);
  return (
    working !== undefined && working.integrationId === 'gitlab' && sourceExternalId(working) === mergeRequest.sourceKey
  );
}

export function gitlabMergeRequestTrusted(context: Pick<FactoryGitLabRuleContext, 'mergeRequest' | 'item'>): boolean {
  const { mergeRequest, item } = context;
  if (!mergeRequest) return false;
  if (mergeRequest.factoryAuthored) return true;
  if (item && isPullRequestCard(item)) return authorTrusted(item.metadata);
  const attached = item
    ? pullRequestSources(item).find(
        source => source.integrationId === 'gitlab' && sourceExternalId(source) === mergeRequest.sourceKey,
      )
    : undefined;
  if (item && attached) return trustedPullRequestSource(item, attached);
  return mergeRequest.authorTrusted === true;
}

export class GitLabRules {
  constructor(private readonly options: GitLabRulesOptions) {}

  /** Brings the project's boards up to date, so the sync reads below see its stored boards. */
  async loadBoards(scope: StoredBoardScope): Promise<void> {
    await toBoardSource(this.options.boards).load(scope);
  }

  /** The project's loaded boards; {@link loadBoards} runs before an event is handled. */
  #boards(scope: StoredBoardScope): BoardRegistry {
    return toBoardSource(this.options.boards).forProject(scope);
  }

  async targetForCard(
    orgId: string,
    projectId: string,
    host: string,
    repositoryId: number,
  ): Promise<IntakeTarget | undefined> {
    const match = (await this.#targets(String(repositoryId), host)).find(
      ({ target }) => target.orgId === orgId && target.factoryProjectId === projectId,
    );
    if (!match) return;
    const link = match.target.projectRepository;
    return { orgId, projectId, linkId: link.id, connectionId: link.connectionId };
  }

  async accept(
    deliveries: IntakeDeliveries,
    parsed: ParsedGitLabWebhook,
    scope?: { orgId: string; projectId?: string; linkId?: string; generation?: string },
  ): Promise<GitLabIngressResult> {
    const { payload } = parsed;
    const host = hostFromPayload(parsed);
    const project = object(payload.project);
    const projectId = number(project?.id);
    const projectPath = string(project?.path_with_namespace);
    const attrs = object(payload.object_attributes);
    const iid = number(attrs?.iid);
    const actor = string(payload.user_username) ?? string(object(payload.user)?.username);
    if (!host || !projectId || !projectPath || !attrs || !iid || !actor || !eventName(parsed))
      return { status: 'ignored' };
    const mr = parsed.event === 'Merge Request Hook';
    const snapshot =
      Boolean(scope) || parsed.deliveryId.startsWith('poll:') || parsed.deliveryId.startsWith('reconcile:');
    const changes = object(payload.changes);
    const delta = (key: string, list: (value: unknown) => string[]) => {
      const diff = object(changes?.[key]);
      return diff ? { previous: list(diff.previous), current: list(diff.current) } : undefined;
    };
    const updated = timestamp(attrs.updated_at);
    const revision = updated === undefined ? undefined : new Date(updated).toISOString();
    const groups = new Map<string, IntakeTarget[]>();
    for (const { target } of await this.#targets(String(projectId), host)) {
      const { orgId, factoryProjectId, projectRepository: link } = target;
      if (
        scope &&
        (scope.orgId !== orgId ||
          (scope.linkId && scope.linkId !== link.id) ||
          (scope.projectId && scope.projectId !== factoryProjectId))
      )
        continue;
      const rows = groups.get(orgId) ?? [];
      rows.push({ orgId, projectId: factoryProjectId, linkId: link.id, connectionId: link.connectionId });
      groups.set(orgId, rows);
    }
    for (const targets of groups.values()) {
      const labels = attrs.labels ?? payload.labels;
      const merged = attrs.state === 'merged' || attrs.action === 'merge';
      const closed = merged || attrs.state === 'closed' || attrs.action === 'close';
      await deliveries.accept({
        integrationId: 'gitlab',
        installationId: host,
        sourceId: String(projectId),
        externalId: String(iid),
        targets,
        deliveryId: scope?.generation
          ? `${parsed.deliveryId}:${revision ?? ''}:${scope.generation}`
          : parsed.deliveryId,
        kind: mr ? 'pull-request' : 'issue',
        revision,
        item: {
          title: string(attrs.title),
          url: string(attrs.url) ?? string(attrs.web_url),
          createdAt: string(attrs.created_at),
          state: closed ? 'closed' : 'open',
          author: string(object(attrs.author)?.username),
          labels: labelNames(labels),
          assignees: usernames(payload.assignees ?? attrs.assignees),
        },
        pullRequest: mr
          ? {
              merged,
              draft: boolean(attrs.draft) ?? boolean(attrs.work_in_progress) ?? false,
              headBranch: string(attrs.source_branch) ?? '',
              baseBranch: string(attrs.target_branch) ?? '',
              headRepositoryId: number(attrs.source_project_id),
              headSha: string(object(attrs.last_commit)?.id),
              requestedReviewers: usernames(payload.reviewers ?? attrs.reviewers),
              closingIssues: closingIssueNumbers(string(attrs.description), {
                provider: 'gitlab',
                repository: projectPath,
              }),
            }
          : undefined,
        change: snapshot
          ? undefined
          : {
              actor: { login: actor },
              action: closed
                ? 'closed'
                : attrs.action === 'open'
                  ? 'opened'
                  : attrs.action === 'reopen'
                    ? 'reopened'
                    : 'edited',
              titleChanged: Boolean(changes?.title),
              bodyChanged: Boolean(changes?.description),
            },
        gitlab: {
          projectPath,

          actorId: snapshot ? undefined : (number(object(payload.user)?.id) ?? number(payload.user_id)),
          authorId: number(attrs.author_id),
          labelColors: labelColors(labels),
          headUpdate: parsed.deliveryId.startsWith('poll:merge-request-head:'),
          labels: delta('labels', labelNames),
          assignees: delta('assignees', usernames),
        },
      });
    }
    return { status: groups.size ? 'committed' : 'ignored', settled: false };
  }

  async evaluate(event: IntakeEvent, previous: number | null = null) {
    const item = event.item;
    let projection: CurrentProjection | undefined;
    const { change, gitlab, pullRequest: mr } = event;
    if (!gitlab) throw Error('Missing GitLab facts');
    if (!event.revision) {
      const target = (await this.#targets(event.sourceId, event.installationId)).find(({ target }) =>
        event.targets.some(
          row =>
            row.orgId === target.orgId &&
            row.projectId === target.factoryProjectId &&
            row.linkId === target.projectRepository.id &&
            row.connectionId === target.projectRepository.connectionId,
        ),
      );
      const stored = target?.connectionIds[0];
      if (!stored) return { status: 'missing' as const, revision: previous };
      const provider = this.options.gitlab;
      if (!provider.readWorkItem) throw Error('GitLab refresh unavailable');
      const connection = (await provider.resolveActiveConnectionForHost?.(stored, event.installationId)) ?? stored;
      const current = await provider.readWorkItem(
        connection,
        event.sourceId,
        mr ? 'merge_request' : 'issue',
        Number(event.externalId),
      );
      const revision = timestamp(current.updated_at);
      const closed = current.state === 'closed' || current.state === 'merged';
      if (
        closed !== (item.state === 'closed') ||
        (mr &&
          (mr.merged !== (current.state === 'merged') ||
            (mr.headSha && 'sha' in current && mr.headSha !== current.sha))) ||
        (previous !== null && revision !== undefined && revision < previous)
      ) {
        return { status: 'stale' as const, revision: previous };
      }
      // Live state belongs to the card, not to the actor or revision of this edge.
      projection = {
        title: current.title,
        labels: current.labels ?? [],
        assignees: usernames(current.assignees),
        updatedAt: current.updated_at,
      };
    }
    const users = (names?: string[]) => names?.map(username => ({ username }));
    const action = mr?.merged
      ? 'merge'
      : item.state === 'closed'
        ? 'close'
        : gitlab.headUpdate || change?.action === 'edited'
          ? 'update'
          : change?.action === 'reopened'
            ? 'reopen'
            : 'open';
    const parsed: ParsedGitLabWebhook = {
      event: mr ? 'Merge Request Hook' : 'Issue Hook',
      deliveryId: event.deliveryId,
      instanceHost: event.installationId,
      payload: {
        user_username: change?.actor.login ?? '__factory_poll__',
        user_id: gitlab.actorId,
        project: { id: Number(event.sourceId), path_with_namespace: gitlab.projectPath },
        object_attributes: {
          iid: Number(event.externalId),
          action,
          state: mr?.merged ? 'merged' : item.state === 'closed' ? 'closed' : 'opened',
          title: item.title,
          url: item.url,
          created_at: item.createdAt,
          updated_at: event.revision,
          author: { username: item.author },
          author_id: gitlab.authorId,
          labels: item.labels?.map(title => ({ title, color: gitlab.labelColors[title] })),
          assignees: users(item.assignees),
          reviewers: users(mr?.requestedReviewers),
          source_branch: mr?.headBranch,
          target_branch: mr?.baseBranch,
          source_project_id: mr?.headRepositoryId,
          draft: mr?.draft,
          last_commit: { id: mr?.headSha },
          description: mr?.closingIssues.map(n => `Closes #${n}`).join('\n'),
        },
        changes: {
          title: change?.titleChanged ? {} : undefined,
          description: change?.bodyChanged ? {} : undefined,
          labels: gitlab.labels,
          assignees: gitlab.assignees
            ? { previous: users(gitlab.assignees.previous), current: users(gitlab.assignees.current) }
            : undefined,
        },
      },
    };
    const result = await this.ingest(parsed, event.targets, projection);
    return {
      status: result.status,
      revision: event.revision ? Date.parse(event.revision) : previous,
      rediscover: event.deliveryId.startsWith('poll:') && !settled(result),
    };
  }

  async ingest(
    parsed: ParsedGitLabWebhook,
    scope?: IntakeTarget[],
    projection?: CurrentProjection,
  ): Promise<GitLabIngressResult> {
    const event = eventName(parsed);
    const project = object(parsed.payload.project);
    const projectId = number(project?.id);
    const projectPath = string(project?.path_with_namespace);
    const host = hostFromPayload(parsed);
    const username = string(parsed.payload.user_username) ?? string(object(parsed.payload.user)?.username);
    if (!event || !projectId || !projectPath || !host || !username) return { status: 'ignored' };

    const targets = await this.#targets(String(projectId), host);
    if (targets.length === 0) return { status: 'ignored' };
    const results: GitLabIngressResult[] = [];
    for (const target of targets) {
      if (
        scope &&
        !scope.some(
          row =>
            row.orgId === target.target.orgId &&
            row.projectId === target.target.factoryProjectId &&
            row.linkId === target.target.projectRepository.id &&
            row.connectionId === target.target.projectRepository.connectionId,
        )
      )
        continue;
      await this.loadBoards(target.target);
      results.push(
        await this.#ingestProject(parsed, event, projectId, projectPath, host, username, target, projection),
      );
    }
    return combined(results);
  }

  async #targets(repositoryExternalId: string, host: string): Promise<ProjectTarget[]> {
    const grouped = new Map<string, ProjectTarget>();
    const keys = (await this.options.sourceControl.projectRepositories.listConfiguredExternalKeys()).filter(
      key => key.repositoryExternalId === repositoryExternalId,
    );
    for (const key of keys) {
      const targets = await this.options.sourceControl.projectRepositories.listByExternalRepository({
        installationExternalId: key.installationExternalId,
        repositoryExternalId,
      });
      for (const target of targets) {
        const installation = await this.options.sourceControl.installations.findByExternalId({
          orgId: target.orgId,
          externalId: key.installationExternalId,
        });
        const installationHost = string(installation?.providerMetadata.host);
        if (!installationHost || normalizeHost(installationHost) !== normalizeHost(host)) continue;
        const id = `${target.orgId}:${target.factoryProjectId}`;
        const current = grouped.get(id);
        if (current) {
          if (!current.connectionIds.includes(key.installationExternalId)) {
            current.connectionIds.push(key.installationExternalId);
          }
        } else {
          grouped.set(id, { target, connectionIds: [key.installationExternalId] });
        }
      }
    }
    return [...grouped.values()];
  }

  async #ingestProject(
    parsed: ParsedGitLabWebhook,
    event: FactoryGitLabEventName,
    projectId: number,
    projectPath: string,
    host: string,
    username: string,
    target: ProjectTarget,
    projection?: CurrentProjection,
  ): Promise<GitLabIngressResult> {
    const factoryProject = await this.options.projects.get({
      orgId: target.target.orgId,
      id: target.target.factoryProjectId,
    });
    if (!factoryProject) return { status: 'missing' };

    const sourceId = encodeSourceId({ host, projectId: String(projectId) });
    const config = await this.options.intake.getConfig({
      orgId: target.target.orgId,
      integrationIds: ['gitlab'],
    });
    if (!config.gitlab?.enabled || !config.gitlab.sourceIds?.includes(sourceId)) return { status: 'ignored' };
    const binding = (
      await this.options.intake.listBindings({ orgId: target.target.orgId, integrationId: 'gitlab' })
    ).find(
      candidate => candidate.sourceId === sourceId && candidate.factoryProjectId === target.target.factoryProjectId,
    );
    if (!binding) return { status: 'ignored' };

    const connectionIds = [
      ...new Set(
        await Promise.all(
          target.connectionIds.map(
            connectionId => this.options.gitlab.resolveActiveConnectionForHost?.(connectionId, host) ?? connectionId,
          ),
        ),
      ),
    ];

    const attributes = object(parsed.payload.object_attributes);
    const issue = parsed.event === 'Note Hook' ? object(parsed.payload.issue) : attributes;
    const mergeRequest = parsed.event === 'Note Hook' ? object(parsed.payload.merge_request) : attributes;
    const issueIid = number(issue?.iid);
    const mergeRequestIid = number(mergeRequest?.iid);
    const issueSourceKey = issueIid
      ? encodeIssueReference({ host, projectId: String(projectId), issueIid })
      : undefined;
    const mergeRequestKey = mergeRequestIid ? mergeRequestSourceKey(host, projectId, mergeRequestIid) : undefined;
    // A finished card may still be only in the legacy table; copy it so the event finds it.
    await this.options.storage.copyLegacyCards({
      orgId: target.target.orgId,
      factoryProjectId: target.target.factoryProjectId,
      sources: [
        ...(issueSourceKey ? [{ integrationId: 'gitlab', type: 'issue', externalId: issueSourceKey }] : []),
        ...(mergeRequestKey ? [{ integrationId: 'gitlab', type: 'pull-request', externalId: mergeRequestKey }] : []),
      ],
    });
    // The shared list is the cache itself: only the cards handed on to rules are cloned.
    const items = await this.options.storage.listShared({
      orgId: target.target.orgId,
      factoryProjectId: target.target.factoryProjectId,
    });
    const own = (card: Card | undefined) => card && structuredClone(card);
    const issueItem = issueSourceKey
      ? own(
          items.find(
            item =>
              item.externalSource?.integrationId === 'gitlab' && item.externalSource.externalId === issueSourceKey,
          ),
        )
      : undefined;
    // An issue intake turned away (Not routed) changed labels or assignees: run intake again.
    const changes = object(parsed.payload.changes);
    if (
      event === 'issueUpdated' &&
      !issueItem &&
      issueSourceKey &&
      // A closed issue's Not routed record stays until it's filed; a label on it never files it.
      string(issue?.state) === 'opened' &&
      (changes?.labels !== undefined || changes?.assignees !== undefined) &&
      (await this.options.notRouted?.isNotRouted(
        { orgId: target.target.orgId, factoryProjectId: target.target.factoryProjectId },
        issueSourceKey,
      ))
    ) {
      return this.#ingestProject(
        { ...parsed, deliveryId: `${parsed.deliveryId}:intake` },
        'issueOpened',
        projectId,
        projectPath,
        host,
        username,
        target,
      );
    }
    const reviewItem = mergeRequestKey
      ? own(
          items.find(
            item =>
              item.externalSource?.integrationId === 'gitlab' && item.externalSource.externalId === mergeRequestKey,
          ),
        )
      : undefined;
    // A merge request attached to its issue's card, instead of filed on a card of its own.
    const attachedItem =
      mergeRequestKey && !reviewItem
        ? own(items.find(item => carriesAttachedMergeRequest(item, mergeRequestKey)))
        : undefined;
    // A merge request intake turned away (Not routed) changed labels or assignees: run intake again.
    if (
      event === 'mergeRequestUpdated' &&
      !reviewItem &&
      !attachedItem &&
      mergeRequestKey &&
      string(mergeRequest?.state) === 'opened' &&
      (changes?.labels !== undefined || changes?.assignees !== undefined) &&
      (await this.options.notRouted?.isNotRouted(
        { orgId: target.target.orgId, factoryProjectId: target.target.factoryProjectId },
        mergeRequestKey,
      ))
    ) {
      return this.#ingestProject(
        { ...parsed, deliveryId: `${parsed.deliveryId}:intake` },
        'mergeRequestOpened',
        projectId,
        projectPath,
        host,
        username,
        target,
      );
    }
    const headBranch = string(mergeRequest?.source_branch) ?? '';
    // A branch name alone is not proof: a fork can reuse it. Factory pushes to this project only.
    const sourceProjectId = number(mergeRequest?.source_project_id);
    const fromThisProject = sourceProjectId === undefined || sourceProjectId === projectId;
    // A card whose session builds on the merge request's branch, in this project.
    const buildsOnBranch = (item: Card) =>
      item.externalSource?.type !== 'pull-request' &&
      !cardInOtherGitLabProject(item, host, projectId) &&
      Object.values(item.sessions).some(session => session.branch === headBranch);
    const authoringItem = headBranch && fromThisProject ? own(items.find(buildsOnBranch)) : undefined;
    const actorTrusted =
      username !== '__factory_poll__' && (await this.#trusted(connectionIds, String(projectId), username));
    const eventUserId = number(object(parsed.payload.user)?.id) ?? number(parsed.payload.user_id);
    const resolveAuthor = async (
      item: Record<string, unknown> | undefined,
      kind: 'issue' | 'merge_request',
      iid: number | undefined,
    ): Promise<string | undefined> => {
      if (!item || !iid) return undefined;
      const embedded = string(object(item.author)?.username);
      if (embedded) return embedded;
      if (eventUserId && eventUserId === number(item.author_id)) return username;
      for (const connectionId of connectionIds) {
        try {
          const resolved = await this.options.gitlab.getWorkItemAuthorUsername(
            connectionId,
            String(projectId),
            kind,
            iid,
          );
          if (resolved) return resolved;
        } catch {
          // Another active credential may cover this project; otherwise leave author trust unset.
        }
      }
      return undefined;
    };
    const [issueAuthor, mergeRequestAuthor] = await Promise.all([
      resolveAuthor(issue, 'issue', issueIid),
      resolveAuthor(mergeRequest, 'merge_request', mergeRequestIid),
    ]);
    const authorTrusted = async (author: string | undefined): Promise<boolean> => {
      if (!author) return false;
      return author === username ? actorTrusted : this.#trusted(connectionIds, String(projectId), author);
    };
    const [issueAuthorTrusted, mergeRequestAuthorTrusted] = await Promise.all([
      authorTrusted(issueAuthor),
      authorTrusted(mergeRequestAuthor),
    ]);
    const actor: FactoryRuleActor = {
      type: 'gitlab',
      username,
      trusted: actorTrusted,
      factoryAuthored: username !== '__factory_poll__' && (await this.#isFactoryUser(connectionIds, username)),
    };
    // A merge request seen for the first time is filed on the card whose branch it comes from,
    // when its board reviews merge requests. Otherwise, whoever opened it, it links to the card of
    // the issue its description says it closes. Linking runs nothing: an outsider's merge request
    // is recorded as untrusted there.
    // A card with no source of its own (a manual card) never takes one: the merge request would
    // become its only source and turn it into a merge request card. A GitHub card keeps only
    // GitHub pull requests, so a merge request on its session's branch gets its own card.
    const eligibleHome = (card: Card) =>
      card.externalSource !== null &&
      card.externalSource.integrationId !== 'github' &&
      card.externalSource.type !== 'pull-request' &&
      !isTerminalWorkItem(this.#boards(card), card);
    let home: { card: Card; reason: FactoryPullRequestHome['reason'] } | undefined;
    let closed: Card[] = [];
    if (event === 'mergeRequestOpened' && mergeRequestKey && !reviewItem && !attachedItem) {
      closed = closingIssueNumbers(string(mergeRequest?.description), {
        provider: 'gitlab',
        repository: projectPath,
      }).flatMap(iid => {
        const key = encodeIssueReference({ host, projectId: String(projectId), issueIid: iid });
        const card = items.find(
          item =>
            item.externalSource?.integrationId === 'gitlab' &&
            item.externalSource.externalId === key &&
            eligibleHome(item),
        );
        return card ? [card] : [];
      });
      // The Factory's own merge requests come under a trusted account.
      if (
        authoringItem &&
        (actorTrusted || mergeRequestAuthorTrusted) &&
        eligibleHome(authoringItem) &&
        pullRequestReviewPhase(this.#boards(authoringItem).get(boardForWorkItem(authoringItem))) !== undefined
      ) {
        home = { card: authoringItem, reason: 'authored' };
      } else if (closed[0]) {
        // It is held by the first issue it closes; the others link to it.
        home = { card: closed[0], reason: 'closes' };
      }
    }
    const alsoCloses = home ? [...new Set(closed.map(card => card.id))].filter(id => id !== home.card.id) : [];
    const pullRequestHome: FactoryPullRequestHome | undefined = home
      ? { workItemId: home.card.id, reason: home.reason, ...(alsoCloses.length > 0 ? { alsoCloses } : {}) }
      : undefined;
    // An attached merge request's state lives on its own source, never the issue's.
    if ((event === 'mergeRequestMerged' || event === 'mergeRequestClosed') && attachedItem && mergeRequestKey) {
      const merged = event === 'mergeRequestMerged';
      await this.options.storage.syncWorkItemSource({
        orgId: attachedItem.orgId,
        factoryProjectId: attachedItem.factoryProjectId,
        provider: 'gitlab',
        externalId: `pull-request:${mergeRequestKey}`,
        patch: { state: merged ? 'merged' : 'closed', metadata: { state: 'closed', merged } },
      });
    }
    // The sweep settles a closed merge request on its own card and never checks that card again, so a reopen opens it here.
    if (event === 'mergeRequestOpened' && string(attributes?.action)?.toLowerCase() === 'reopen' && reviewItem) {
      const metadata = { ...reviewItem.workItem.metadata, ...reviewItem.metadata };
      if (metadata.state === 'closed') {
        await this.options.storage.syncCard({
          orgId: reviewItem.orgId,
          id: reviewItem.id,
          userId: CARD_SYNC_USER_ID,
          patch: {
            metadata: {
              state: 'open',
              merged: false,
              ...(metadata[FACTORY_PULL_REQUEST_RECONCILIATION_KEY] === undefined
                ? {}
                : { [FACTORY_PULL_REQUEST_RECONCILIATION_KEY]: null }),
            },
          },
        });
      }
    }

    // A push moves the head a recorded review verdict was given on. Recording
    // the new head lets the verdict badge show that it is outdated, while the
    // verdict itself stays so the next pass still runs as a re-review. It is
    // recorded before the push is evaluated: the dispatcher can apply the
    // re-review transition as soon as it commits, and the pass it starts names
    // the head it covers, which must be the pushed one.
    const lastCommit = object(mergeRequest?.last_commit);
    const headSha = string(lastCommit?.id)?.toLowerCase();
    // Without an update time the commit time still orders the push; dropping
    // the write would leave the pass naming the head the last verdict covered.
    const headAt = timestamp(mergeRequest?.updated_at) ?? timestamp(lastCommit?.timestamp);
    const unchangedListedHead =
      parsed.deliveryId.startsWith('poll:merge-request-head:') &&
      headAt !== undefined &&
      reviewItem?.metadata?.pullRequestHeadSha === headSha &&
      (reviewItem?.metadata?.pullRequestHeadAt !== headAt ||
        reviewItem?.metadata?.pullRequestHeadDeliveryId !== parsed.deliveryId);
    let pushedReviewItem = reviewItem;
    if (event === 'mergeRequestUpdated' && headSha && attachedItem && mergeRequestIid) {
      await recordPullRequestHead(this.options.storage, {
        orgId: attachedItem.orgId,
        id: attachedItem.id,
        headSha,
        headAt,
        ownedPullRequestNumber: mergeRequestIid,
      });
      if (unchangedListedHead) return { status: 'ignored', settled: true };
    }
    if (event === 'mergeRequestUpdated' && headSha && reviewItem) {
      const parent = items.find(item => item.id === reviewItem.parentWorkItemId);
      // The authoring Work item mirrors the verdict of the merge request it has
      // out; a push to an older one must not mark its successor's verdict.
      await recordPullRequestHead(this.options.storage, {
        orgId: reviewItem.orgId,
        id: reviewItem.id,
        headSha,
        headAt,
        deliveryId: parsed.deliveryId.startsWith('poll:merge-request-head:') ? parsed.deliveryId : undefined,
      });
      if (parent) {
        await recordPullRequestHead(this.options.storage, {
          orgId: parent.orgId,
          id: parent.id,
          headSha,
          headAt,
          ownedPullRequestNumber: mergeRequestIid,
        });
      }
      pushedReviewItem = (await this.options.storage.get({ orgId: reviewItem.orgId, id: reviewItem.id })) ?? reviewItem;
      if (unchangedListedHead) return { status: 'ignored', settled: true };
    }
    const ownItem = reviewItem ?? attachedItem;
    const openedItem = (home?.reason === 'authored' ? home.card : undefined) ?? authoringItem;
    const candidates: Array<Card | undefined> =
      event === 'mergeRequestMerged'
        ? [...new Map([ownItem, authoringItem].filter(Boolean).map(item => [item!.id, item!])).values()]
        : event === 'mergeRequestCommented'
          ? [authoringItem ?? ownItem]
          : event === 'mergeRequestOpened'
            ? [openedItem, ...(openedItem ? [openedItem] : [])]
            : event.startsWith('mergeRequest')
              ? [pushedReviewItem ?? attachedItem ?? authoringItem]
              : [issueItem];
    const results = [];
    for (const [index, item] of candidates.entries()) {
      results.push(
        await this.#evaluate({
          projection,
          parsed,
          event,
          projectId,
          projectPath,
          host,
          actor,
          orgId: target.target.orgId,
          factoryProjectId: target.target.factoryProjectId,
          factoryProject,
          board: intakeTarget(this.#boards(target.target)),
          issue,
          issueAuthor,
          issueAuthorTrusted,
          issueIid,
          issueSourceKey,
          mergeRequest,
          mergeRequestAuthor,
          mergeRequestAuthorTrusted,
          mergeRequestIid,
          mergeRequestKey,
          factoryAuthored: Boolean(authoringItem),
          item,
          ...(pullRequestHome ? { pullRequestHome } : {}),
          ingressIdentity: `gitlab:${projectId}:${parsed.deliveryId}${index ? `:${item?.id ?? index}` : ''}`,
          ownsMergeRequest: item !== undefined && item.id === ownItem?.id,
          // A merge request opening concerns two cards: its own card,
          // which the integration handler files against the authoring item,
          // and that authoring item, which its board may react to. The second
          // evaluation runs only the board handler, under an id-suffixed
          // identity so it is not dropped as a replay of the first.
          ...(event === 'mergeRequestOpened'
            ? { mergeRequestOpenedScope: index ? ('board' as const) : ('intake' as const) }
            : {}),
        }),
      );
    }
    // The authoring Work item records which merge request it has out, so the
    // Work transition policy keeps an agent from closing the work while it is
    // open. Sessions carry no repository, so a branch shared by two Work cards
    // is ambiguous and records nothing.
    const branchOwners = headBranch ? items.filter(buildsOnBranch) : [];
    // A merge request filed on its issue's card is tracked there the same way.
    const trackedItem = attachedItem ?? (branchOwners.length === 1 ? authoringItem : undefined);
    if (trackedItem && mergeRequestIid) {
      await this.#trackOpenMergeRequest({
        orgId: trackedItem.orgId,
        id: trackedItem.id,
        event,
        mergeRequestIid,
        eventAt: timestamp(mergeRequest?.updated_at),
        opened: string(mergeRequest?.state) === 'opened' && (actorTrusted || mergeRequestAuthorTrusted),
        headSha: string(object(mergeRequest?.last_commit)?.id)?.toLowerCase(),
        // Only a merge request the card wrote is the one it has out. One filed there because it
        // closes the issue is someone else's work: recording it would stop the builder's own
        // self-review and merge request.
        ownedByCard: trackedItem.id !== attachedItem?.id || cardOwnsBranch(trackedItem, headBranch),
      });
    }
    const result = combined(results);
    const headWithoutCard = parsed.deliveryId.startsWith('poll:merge-request-head:') && !reviewItem && !attachedItem;
    return headWithoutCard ? { ...result, settled: false } : result;
  }

  /**
   * Records or clears the merge request a Work card has out. Each merge
   * request's last applied event time is kept on the card, so an opening that
   * is older than a close already applied (a replay, or a close delivered
   * first) is ignored, while a genuine reopen is newer and records it again.
   */
  async #trackOpenMergeRequest(input: {
    orgId: string;
    id: string;
    event: string;
    mergeRequestIid: number;
    eventAt: number | undefined;
    opened: boolean;
    headSha: string | undefined;
    ownedByCard: boolean;
  }): Promise<void> {
    const settling = input.event === 'mergeRequestMerged' || input.event === 'mergeRequestClosed';
    if (input.event !== 'mergeRequestOpened' && !settling) return;
    const key = String(input.mergeRequestIid);
    for (let attempt = 0; attempt < 3; attempt++) {
      const item = await this.options.storage.get({ orgId: input.orgId, id: input.id });
      if (!item) return;
      const events = object(item.metadata?.mergeRequestEvents) ?? {};
      const last = object(events[key]);
      const lastAt = number(last?.at);
      if (input.eventAt !== undefined && lastAt !== undefined && lastAt >= input.eventAt) return;
      // Without a timestamp, only an opening that no close has settled is trusted.
      if (input.eventAt === undefined && !settling && last?.open === false) return;
      if (!settling && !input.opened) return;
      const recorded = item.metadata?.openPullRequestNumber;
      const patch: Record<string, unknown> = {
        mergeRequestEvents: { ...events, [key]: { at: input.eventAt ?? lastAt ?? null, open: !settling } },
      };
      if (!settling && input.ownedByCard) {
        // A head recorded for an earlier merge request must not mark this one's
        // verdict outdated. A replayed opening of the merge request already
        // recorded keeps the head its pushes left.
        if (recorded !== input.mergeRequestIid) {
          patch.pullRequestHeadSha = input.headSha ?? null;
          patch.pullRequestHeadAt = input.eventAt ?? null;
        }
        patch.openPullRequestNumber = input.mergeRequestIid;
      } else if (settling && recorded === input.mergeRequestIid) {
        // With several merge requests on the card, the newest one its sessions opened is out next;
        // someone else's merge request never becomes the card's own.
        patch.openPullRequestNumber = newestOwnedOpenPullRequestNumber(item, input.mergeRequestIid);
        if (input.event === 'mergeRequestMerged' && typeof item.metadata?.reviewVerdict === 'string') {
          patch.reviewVerdict = null;
        }
        const settledReviews =
          input.event === 'mergeRequestMerged'
            ? settledOutcomeRecords(item.metadata, input.mergeRequestIid)
            : undefined;
        if (settledReviews) patch[OUTCOME_RECORDS_METADATA_KEY] = settledReviews;
      }
      try {
        await this.options.storage.update({
          orgId: item.orgId,
          id: item.id,
          userId: CARD_SYNC_USER_ID,
          expectedRevision: item.revision,
          patch: { metadata: patch },
        });
        return;
      } catch (error) {
        if (!(error instanceof WorkItemUpdateConflictError)) throw error;
      }
    }
  }

  /** Whether the event's user is the one Factory's connection acts as, so Factory made the change. */
  async #isFactoryUser(connectionIds: string[], username: string): Promise<boolean> {
    const normalized = username.trim().toLowerCase();
    for (const connectionId of connectionIds) {
      try {
        const factoryUser = await this.options.gitlab.getCurrentUsername?.(connectionId);
        if (factoryUser?.trim().toLowerCase() === normalized) return true;
      } catch {
        // Try the other active credentials; otherwise the change counts as a person's.
      }
    }
    return false;
  }

  async #trusted(connectionIds: string[], projectId: string, username: string): Promise<boolean> {
    for (const connectionId of connectionIds) {
      try {
        const level = await this.options.gitlab.getProjectMemberAccessLevel(connectionId, projectId, username);
        if (level !== undefined) return level >= GITLAB_TRUSTED_ACCESS_LEVEL;
      } catch {
        // Try another active credential covering the same canonical project; otherwise fail closed.
      }
    }
    return false;
  }

  async #evaluate(
    input: {
      projection?: CurrentProjection;
      parsed: ParsedGitLabWebhook;
      event: FactoryGitLabEventName;
      projectId: number;
      projectPath: string;
      host: string;
      actor: FactoryRuleActor;
      orgId: string;
      factoryProjectId: string;
      factoryProject: { createdAt: Date };
      board: FactoryRuleIntakeTarget | undefined;
      issue: Record<string, unknown> | undefined;
      issueAuthor: string | undefined;
      issueAuthorTrusted: boolean;
      issueIid: number | undefined;
      issueSourceKey: string | undefined;
      mergeRequest: Record<string, unknown> | undefined;
      mergeRequestAuthor: string | undefined;
      mergeRequestAuthorTrusted: boolean;
      mergeRequestIid: number | undefined;
      mergeRequestKey: string | undefined;
      factoryAuthored: boolean;
      item: Card | undefined;
      pullRequestHome?: FactoryPullRequestHome;
      ingressIdentity: string;
      mergeRequestOpenedScope?: 'intake' | 'board';
      /**
       * Whether `item` is the merge request's own card or the card it is attached to. A card that
       * only shares the merge request's branch never hears of its label or assignee changes.
       */
      ownsMergeRequest?: boolean;
      /**
       * Whether the card works on the merge request, as the first attempt saw it. A close or merge
       * marks the merge request's source settled before evaluation, so a stale retry re-reading the
       * card would no longer count it as the one the card works on.
       */
      mergeRequestWorking?: boolean;
    },
    attempt = 1,
  ): Promise<{ status: IngressStatus }> {
    const note = object(input.parsed.payload.object_attributes);
    const issueAuthor = input.issueAuthor;
    const mergeRequestAuthor = input.mergeRequestAuthor;
    const mergeRequestState = string(input.mergeRequest?.state);
    const context: FactoryGitLabRuleContext = {
      tenant: { orgId: input.orgId, projectId: input.factoryProjectId },
      actor: input.actor,
      ingress: { type: 'gitlab', id: input.ingressIdentity },
      cause: `gitlab.${input.event}`,
      causalChain: [],
      configVersion: this.options.configVersion,
      ...(input.item
        ? {
            item: {
              id: input.item.id,
              source:
                input.item.externalSource?.type === 'pull-request'
                  ? ('gitlab-pr' as const)
                  : input.item.externalSource?.integrationId === 'gitlab'
                    ? ('gitlab-issue' as const)
                    : ('manual' as const),
              sourceKey: input.item.externalSource?.externalId ?? null,
              parentWorkItemId: input.item.parentWorkItemId,
              title: input.item.title,
              url: input.item.externalSource?.url ?? null,
              stages: input.item.stages,
              workItem: input.item.workItem,
              acceptedAt: input.item.acceptedAt,
              metadata: input.item.metadata,
            },
            board: boardForWorkItem(input.item),
            itemRevision: input.item.revision,
            ...rulePhaseField(this.#boards(input), input.item),
            ...withPullRequestLoop(this.#boards(input), input.item),
          }
        : {}),
      ...(input.board ? { intake: input.board } : {}),
      ...(input.pullRequestHome ? { pullRequestHome: input.pullRequestHome } : {}),
      ...(input.mergeRequestOpenedScope === 'intake' ? { mergeRequestIntake: true } : {}),
      event: input.event,
      deliveryId: input.parsed.deliveryId,
      factory: { createdAt: input.factoryProject.createdAt.toISOString() },
      repository: { id: input.projectId, fullName: input.projectPath, host: input.host },
      ...(input.issueIid && input.issueSourceKey && string(input.issue?.title)
        ? {
            issue: {
              number: input.issueIid,
              sourceKey: input.issueSourceKey,
              title: string(input.issue?.title)!,
              url:
                string(input.issue?.url) ??
                string(input.issue?.web_url) ??
                `https://${input.host}/${input.projectPath}/-/issues/${input.issueIid}`,
              ...(string(input.issue?.created_at) ? { createdAt: string(input.issue?.created_at) } : {}),
              ...(string(input.issue?.updated_at) ? { updatedAt: string(input.issue?.updated_at) } : {}),
              assignees: usernames(input.parsed.payload.assignees ?? input.issue?.assignees),
              labels: labelNames(input.issue?.labels ?? input.parsed.payload.labels),
              labelColors: labelColors(input.issue?.labels ?? input.parsed.payload.labels),
              state: string(input.issue?.state) === 'closed' ? ('closed' as const) : ('open' as const),
              ...(issueAuthor ? { author: issueAuthor } : {}),
              authorTrusted: input.issueAuthorTrusted,
            },
          }
        : {}),
      ...(input.parsed.event === 'Note Hook' && number(note?.id)
        ? {
            note: {
              id: number(note?.id)!,
              ...(string(note?.note) ? { body: string(note?.note) } : {}),
              ...(string(note?.url) ? { url: string(note?.url) } : {}),
              ...(string(object(input.parsed.payload.user)?.username)
                ? { author: string(object(input.parsed.payload.user)?.username) }
                : {}),
              ...(string(note?.created_at) ? { createdAt: string(note?.created_at) } : {}),
              ...(string(note?.updated_at) ? { updatedAt: string(note?.updated_at) } : {}),
            },
          }
        : {}),
      ...(input.mergeRequestIid && input.mergeRequestKey && string(input.mergeRequest?.title)
        ? {
            mergeRequest: {
              number: input.mergeRequestIid,
              sourceKey: input.mergeRequestKey,
              title: string(input.mergeRequest?.title)!,
              url:
                string(input.mergeRequest?.url) ??
                string(input.mergeRequest?.web_url) ??
                `https://${input.host}/${input.projectPath}/-/merge_requests/${input.mergeRequestIid}`,
              ...(string(input.mergeRequest?.created_at) ? { createdAt: string(input.mergeRequest?.created_at) } : {}),
              state:
                mergeRequestState === 'closed' || mergeRequestState === 'merged'
                  ? ('closed' as const)
                  : ('open' as const),
              draft: boolean(input.mergeRequest?.draft) ?? boolean(input.mergeRequest?.work_in_progress) ?? false,
              merged: input.event === 'mergeRequestMerged' || mergeRequestState === 'merged',
              assignees: usernames(input.parsed.payload.assignees ?? input.mergeRequest?.assignees),
              reviewers: usernames(input.parsed.payload.reviewers ?? input.mergeRequest?.reviewers),
              labels: labelNames(input.mergeRequest?.labels ?? input.parsed.payload.labels),
              labelColors: labelColors(input.mergeRequest?.labels ?? input.parsed.payload.labels),
              ...(mergeRequestAuthor ? { author: mergeRequestAuthor } : {}),
              authorTrusted: input.mergeRequestAuthorTrusted,
              factoryAuthored: input.factoryAuthored,
              headBranch: string(input.mergeRequest?.source_branch) ?? '',
              baseBranch: string(input.mergeRequest?.target_branch) ?? '',
            },
          }
        : {}),
    };
    const boardEvent = boardEventFor(context);
    if (boardEvent) context.boardEvent = boardEvent;
    const boardRules = boardEventHandlers(
      this.#boards(input),
      input.mergeRequestOpenedScope === 'intake' ? undefined : eventBoardId(context),
      'gitlab',
    );
    const rule = selectEventRule(this.options.gitlab.rules, boardRules, input.event);
    // A board that switched the handler off leaves the authoring card nothing to answer; skip
    // recording an empty evaluation for it.
    if (input.mergeRequestOpenedScope === 'board' && !rule) return { status: 'ignored' };
    const ownedByDeployment = deploymentOwnsEvent(boardRules, input.event);
    let decision: FactoryRuleDecision | void = undefined;
    let decisions: Record<string, unknown>[] = [];
    let outcome: { status: 'accepted' | 'rejected'; code?: string; reason?: string } = { status: 'accepted' };
    try {
      decision = rule ? await withRuleTimeout(Promise.resolve(rule(Object.freeze(context)))) : undefined;
      if (decision?.type === 'reject') {
        outcome = { status: 'rejected', code: decision.code, reason: decision.reason };
      } else if (decision) {
        const live = input.projection;
        if (live && decision.type === 'upsertLinkedWorkItem') {
          const observed =
            decision.source === 'gitlab-issue'
              ? context.issue
              : decision.source === 'gitlab-pr'
                ? context.mergeRequest
                : undefined;
          if (observed && decision.sourceKey === observed.sourceKey) {
            decision = {
              ...decision,
              title: decision.title === observed.title ? live.title : decision.title,
              metadata: { ...decision.metadata, labels: live.labels, assignees: live.assignees },
            };
          }
        }
        decisions = validateFactoryRuleDecisions([decision]).map(entry => {
          assertFactoryDecisionTarget(
            entry,
            this.#boards(input),
            input.item ? boardForWorkItem(input.item) : undefined,
          );
          return { ...entry };
        });
      }
    } catch (error) {
      const timedOut = error instanceof Error && error.message === 'FACTORY_RULE_TIMEOUT';
      outcome = {
        status: 'rejected',
        code: timedOut ? 'timeout' : 'rule_error',
        reason: timedOut
          ? 'Factory rule evaluation timed out.'
          : error instanceof Error
            ? error.message.slice(0, 2_000)
            : 'Factory GitLab rule failed.',
      };
    }
    if (ownedByDeployment) decisions = decisions.map(withoutRouteEvent);
    if (!decision && !ownedByDeployment && outcome.status === 'accepted') {
      const changes = object(input.parsed.payload.changes);
      const routed =
        (await routeEventDecision(context, this.options.storage, {
          orgId: input.orgId,
          factoryProjectId: input.factoryProjectId,
        })) ??
        activitySignalFor(context, {
          edited: Boolean(object(changes?.title) || object(changes?.description)),
          noteEdited: string(object(input.parsed.payload.object_attributes)?.action)?.toLowerCase() === 'update',
        });
      if (routed) decisions = [{ ...routed }];
    }
    // A label or assignee change goes to the card's routes whatever else the delivery decided.
    const update =
      !ownedByDeployment &&
      outcome.status === 'accepted' &&
      (input.event !== 'mergeRequestUpdated' || input.ownsMergeRequest)
        ? updateEventFor(context, object(input.parsed.payload.changes))
        : undefined;
    if (update) {
      decisions = [
        ...decisions,
        {
          ...cardUpdateDecision(
            input.ingressIdentity,
            update,
            input.actor.type === 'gitlab' && input.actor.factoryAuthored,
          ),
        },
      ];
    }
    if (context.mergeRequest) {
      const trusted = gitlabMergeRequestTrusted(context);
      // An unknown actor — a polled or system delivery — vouches for nothing. Factory's own
      // account counts by authorship, whatever its membership lookup says.
      const actorTrusted = context.actor.type === 'gitlab' && (context.actor.trusted || context.actor.factoryAuthored);
      const working = input.mergeRequestWorking ?? gitlabMergeRequestWorking(context);
      decisions = decisions.map(entry => withPullRequestTrust(entry, { trusted, actorTrusted, working }));
    }

    // The item's current labels and assignees go on its own card in the same write as the update,
    // so routes reading `item.labels` or `item.assignees` see them; a redelivery writes nothing.
    const lists =
      update && input.item && (update.type === 'work_item.updated' || context.item?.source === 'gitlab-pr')
        ? currentLists(input.item, input.parsed.payload, input.projection)
        : undefined;
    const committed = await this.options.storage.commitRuleEvaluation({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
      workItemId: input.item?.id ?? null,
      ingress: { identity: input.ingressIdentity },
      expectedRevision: input.item?.revision ?? null,
      actor: { ...input.actor },
      outcome,
      decisions,
      causalChain: [],
      now: new Date(),
      ...(lists ? { cardMetadata: { userId: 'factory-rule-dispatcher', metadata: lists } } : {}),
    });
    if (committed.status === 'stale') {
      // Nothing was persisted: re-read the item and evaluate again at its fresh revision.
      if (attempt >= MAX_STALE_RULE_ATTEMPTS) {
        throw new Error(`Factory GitLab rule evaluation for ${input.ingressIdentity} kept losing revision races.`);
      }
      const fresh = input.item ? await this.options.storage.get({ orgId: input.orgId, id: input.item.id }) : null;
      if (input.item && !fresh) return { status: 'missing' };
      const settles = input.event === 'mergeRequestMerged' || input.event === 'mergeRequestClosed';
      return this.#evaluate(
        {
          ...input,
          item: fresh ?? undefined,
          ...(settles && context.mergeRequest
            ? { mergeRequestWorking: input.mergeRequestWorking ?? gitlabMergeRequestWorking(context) }
            : {}),
        },
        attempt + 1,
      );
    }
    return { status: committed.status };
  }
}

/**
 * The labels and assignees a hook reports as current, with when GitLab changed them. A list from a
 * hook older than the one that last wrote it is left out, so a late hook can't roll it back.
 */
function currentLists(
  item: Card,
  payload: Record<string, unknown>,
  live?: CurrentProjection,
): Record<string, unknown> | undefined {
  const changes = object(payload.changes);
  const updatedAt = live?.updatedAt ?? string(object(payload.object_attributes)?.updated_at);
  const at = updatedAt === undefined ? Number.NaN : Date.parse(updatedAt);
  const metadata: Record<string, unknown> = {};
  for (const [list, names, key] of [
    ['labels', labelNames, 'gitlabLabelsUpdatedAt'],
    ['assignees', usernames, 'gitlabAssigneesUpdatedAt'],
  ] as const) {
    const change = object(changes?.[list]);
    if (!change) continue;
    const stored = item.metadata?.[key] ?? item.workItem.metadata?.[key];
    const storedAt = typeof stored === 'string' ? Date.parse(stored) : Number.NaN;
    if (!Number.isNaN(at) && !Number.isNaN(storedAt) && at < storedAt) continue;
    metadata[list] = live?.[list] ?? names(change.current);
    if (!Number.isNaN(at)) metadata[key] = updatedAt;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

export function gitlabRules(gitlab: GitLabRulesIntegration, context: IntegrationContext) {
  if (!context.runtime) return undefined;
  return new GitLabRules({
    gitlab,
    sourceControl: context.storage.sourceControl,
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    intake: context.storage.intake,
    configVersion: context.runtime.configVersion,
    boards: context.runtime.boards,
    ...(context.runtime.notRouted ? { notRouted: context.runtime.notRouted } : {}),
  });
}

export function attachGitLabRules(gitlab: GitLabRulesIntegration, context: IntegrationContext) {
  const rules = gitlabRules(gitlab, context);
  if (!rules) return undefined;
  return (event: ParsedGitLabWebhook) =>
    gitlab.eventIntake && (event.event === 'Issue Hook' || event.event === 'Merge Request Hook')
      ? gitlab.eventIntake(event).catch(() => {
          throw new IntakeAcceptanceError();
        })
      : rules.ingest(event);
}
