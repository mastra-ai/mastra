import { createHash } from 'node:crypto';
import {
  authorTrusted,
  closeReason,
  isPullRequestEvent,
  listChange,
  pointedPullRequest,
  primarySource,
  updateEventFacts,
  workItemBranch,
  workItemBranchSource,
} from '@internal/factory-contract';

import type {
  BoardEventFacts,
  ExternalWorkItemSource,
  FactoryGithubEventName,
  FactoryGithubRuleContext,
  FactoryPullRequestHome,
  FactoryRuleActor,
  FactoryRuleDecision,
  FactorySignalActivityDecision,
  WorkItemSourceRow,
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
  trustedPullRequestSource,
  rulePhaseField,
  withPullRequestLoop,
  workingPullRequest,
  workItemPhaseSemantics,
} from '../../boards/index.js';
import type { BoardRegistry } from '../../boards/index.js';
import { OUTCOME_RECORDS_METADATA_KEY, settledOutcomeRecords } from '../../boards/phase-outcomes.js';
import { toBoardSource } from '../../boards/project-boards.js';
import type { ProjectBoardSource } from '../../boards/project-boards.js';
import { cardLabels } from '../../boards/relocate.js';
import type { PullRequest, PullRequestPage, VersionControl } from '../../capabilities/version-control.js';
import { recordIntakeEvent } from '../../metrics/intake.js';
import { requestsChangesVerdict } from '../../review-verdict.js';
import {
  commitCardUpdate,
  deploymentOwnsEvent,
  routeEventDecision,
  selectEventRule,
  withoutRouteEvent,
  withPullRequestTrust,
} from '../../rules/event-rules.js';
import type { CardUpdateStatus, NotRoutedLookup } from '../../rules/event-rules.js';
import { assertFactoryDecisionTarget, validateFactoryRuleDecisions } from '../../rules/validation.js';
import type { StoredBoardScope } from '../../storage/domains/boards/base.js';
import type { IntakeStorage } from '../../storage/domains/intake/base.js';
import type { IntegrationStorageHandle } from '../../storage/domains/integrations/base.js';
import type { FactoryProjectsStorage } from '../../storage/domains/projects/base.js';
import type {
  ExternalRepositoryProjectTarget,
  SourceControlStorageHandle,
} from '../../storage/domains/source-control/base.js';
import type { Card, WorkItemsStorage } from '../../storage/domains/work-items/base.js';
import {
  FACTORY_PULL_REQUEST_RECONCILIATION_KEY,
  WorkItemUpdateConflictError,
} from '../../storage/domains/work-items/base.js';
import type { IntegrationContext, IntegrationHooks } from '../base.js';
import { closingIssueNumbers } from '../closing-references.js';
import { storageCards } from '../kept-cards.js';
import type { CardSource } from '../kept-cards.js';
import { recordPullRequestHead } from '../pull-request-head.js';
import type { GithubAppIdentity } from './app-identity.js';
import type { GithubEventRules } from './default-rules.js';
import type { GithubIntake } from './intake.js';
import type { GithubRepositoryPermission } from './integration.js';
import { githubIssueIntakeSelected } from './issue-intake.js';
import { isRepositoryPullRequest } from './pull-request-source.js';
import { changeRequestTargetKey } from './subscriptions.js';
import type { ParsedGithubWebhook } from './webhook.js';

const TRUSTED_PERMISSIONS = new Set(['write', 'admin']);
const RULE_TIMEOUT_MS = 5_000;
const FACTORY_TRIAGE_COMMENT_MARKER = '<!-- mastra-factory-triage -->';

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

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function timestamp(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function actorLogins(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(actor => {
    const login = string(object(actor)?.login);
    return login ? [login] : [];
  });
}

function sameLabels(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((label, index) => label === b[index]);
}

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(label => {
    if (typeof label === 'string') return label ? [label] : [];
    const name = string(object(label)?.name);
    return name ? [name] : [];
  });
}

function parseFactoryReviewCommand(
  body: string | undefined,
  target: string | undefined,
): { command: 'review' | 're-review'; target: string } | undefined {
  if (!body || !target) return undefined;
  const firstLine = body
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0)
    ?.toLowerCase();
  if (!firstLine) return undefined;
  const mention = `@${target.toLowerCase().replace(/\[bot\]$/, '')}`;
  if (firstLine === `${mention} review`) return { command: 'review', target };
  if (firstLine === `${mention} re-review`) return { command: 're-review', target };
  return undefined;
}

/**
 * Points the card's session at a new comment or an edit on its issue. Only
 * pointers travel (who, where, a link); Factory's own comments are skipped so
 * a session is not woken by what it wrote.
 */
export function activitySignalFor(
  context: Pick<
    FactoryGithubRuleContext,
    'event' | 'item' | 'actor' | 'ingress' | 'repository' | 'issue' | 'issueComment'
  >,
): FactorySignalActivityDecision | undefined {
  const event =
    context.event === 'issueCommentCreated'
      ? ('work_item.commented' as const)
      : context.event === 'issueEdited'
        ? ('work_item.edited' as const)
        : undefined;
  if (!event || !context.item || !context.issue) return undefined;
  if (context.actor.type !== 'github' || context.actor.factoryAuthored) return undefined;
  return {
    type: 'signalActivity',
    idempotencyKey: `${context.ingress.id}:activity`,
    event,
    reference: `${context.repository.fullName}#${context.issue.number}`,
    url: (event === 'work_item.commented' ? context.issueComment?.url : undefined) ?? context.issue.url,
    ...(context.actor.login ? { author: context.actor.login } : {}),
    authorTrusted: context.actor.trusted,
  };
}

/**
 * A label, assignee or reopen delivery filed again as its item's author opening it, so intake
 * judges the author's trust, never that of whoever labelled or reopened it. Undefined when the
 * delivery doesn't name the author.
 */
function openedByAuthor(
  parsed: ParsedGithubWebhook,
  item: Record<string, unknown> | undefined,
): { arrival: ParsedGithubWebhook; login: string } | undefined {
  const author = object(item?.user);
  const login = string(author?.login);
  if (!author || !login) return undefined;
  return {
    arrival: {
      ...parsed,
      deliveryId: `${parsed.deliveryId}:intake`,
      payload: { ...parsed.payload, action: 'opened', sender: author },
    },
    login,
  };
}

/**
 * Whether the delivery's pull request comes from someone with write access, or from Factory: its
 * own card's stamp, the stamp recorded when it joined the card, else its author acting now.
 */
/**
 * Whether the delivery's pull request is the one its card works on: the pull request's own card,
 * Factory's own pull request, the one the card's session opened, or the linked one the card works
 * on. An outsider's pull request linked to an issue's card is not, until a person picks it.
 */
export function githubPullRequestWorking(
  context: Pick<FactoryGithubRuleContext, 'pullRequest' | 'item' | 'repository'>,
): boolean {
  const { pullRequest, item } = context;
  if (!pullRequest || !item) return false;
  if (isPullRequestCard(item) || pullRequest.factoryAuthored) return true;
  return worksOnPullRequest(item, context.repository.id, context.repository.fullName, pullRequest.number);
}

/** Whether an issue card points at, or works on, the repository's pull request `number`. */
function worksOnPullRequest(
  item: Parameters<typeof workingPullRequest>[0],
  repositoryId: number,
  repositoryName: string,
  number: number,
): boolean {
  if (pointedPullRequest(item) === number) return true;
  const working = workingPullRequest(item);
  return working !== undefined && isRepositoryPullRequest(working, repositoryId, repositoryName, number);
}

export function githubPullRequestTrusted(
  context: Pick<FactoryGithubRuleContext, 'pullRequest' | 'item' | 'repository' | 'actor'>,
): boolean {
  const { pullRequest, item } = context;
  if (!pullRequest) return false;
  if (pullRequest.factoryAuthored) return true;
  if (item && isPullRequestCard(item)) return authorTrusted(item.metadata);
  const attached = item
    ? pullRequestSources(item).find(source =>
        isRepositoryPullRequest(source, context.repository.id, context.repository.fullName, pullRequest.number),
      )
    : undefined;
  if (item && attached) return trustedPullRequestSource(item, attached);
  return (
    context.actor.type === 'github' &&
    context.actor.trusted &&
    pullRequest.author !== undefined &&
    context.actor.login === pullRequest.author
  );
}

/** The status change a GitHub delivery reports. `not_planned` and `duplicate` closes are canceled work. */
export function boardEventFor(context: Pick<FactoryGithubRuleContext, 'event' | 'issue'>): BoardEventFacts | undefined {
  switch (context.event) {
    case 'issueOpened':
      return { type: 'work_item.opened' };
    case 'issueReopened':
      return { type: 'work_item.reopened' };
    case 'pullRequestReopened':
      return { type: 'pull_request.reopened' };
    case 'issueClosed': {
      const stateReason = context.issue?.stateReason;
      return {
        type: 'work_item.closed',
        reason: closeReason(stateReason === 'not_planned' || stateReason === 'duplicate'),
      };
    }
    default:
      return undefined;
  }
}

function eventName(parsed: ParsedGithubWebhook): FactoryGithubEventName | undefined {
  const action = string(parsed.payload.action);
  if (parsed.event === 'issues' && action === 'opened') return 'issueOpened';
  if (parsed.event === 'issues' && action === 'edited') {
    const changes = object(parsed.payload.changes);
    return object(changes?.title) || object(changes?.body) ? 'issueEdited' : undefined;
  }
  if (parsed.event === 'issues' && action === 'closed') return 'issueClosed';
  if (parsed.event === 'issues' && action === 'reopened') return 'issueReopened';
  if (parsed.event === 'issue_comment') {
    const issue = object(parsed.payload.issue);
    // A comment on a PR arrives as `issue_comment` with `issue.pull_request` set.
    // It routes to the PR's own event so it binds to the authoring Work item via
    // provenance instead of being mistaken for a comment on an issue of the same
    // number. Edits and deletions are not new feedback, with one exception: the
    // review skill updates its earlier request-changes verdict in place instead
    // of posting a new one, and that edit is the only handoff the author gets.
    if (object(issue?.pull_request)) {
      if (action === 'created') return 'pullRequestCommentCreated';
      return action === 'edited' && editedRequestChangesVerdict(parsed.payload, parsed.payload.comment)
        ? 'pullRequestCommentCreated'
        : undefined;
    }
    if (action === 'created') return 'issueCommentCreated';
    if (action === 'edited') return 'issueCommentEdited';
    if (action === 'deleted') return 'issueCommentDeleted';
  }
  if (parsed.event === 'pull_request' && action === 'opened') return 'pullRequestOpened';
  if (parsed.event === 'pull_request' && action === 'synchronize') return 'pullRequestUpdated';
  if (parsed.event === 'pull_request' && action === 'closed') {
    return boolean(object(parsed.payload.pull_request)?.merged) ? 'pullRequestMerged' : 'pullRequestClosed';
  }
  if (parsed.event === 'pull_request' && action === 'review_requested') return 'pullRequestReviewRequested';
  if (parsed.event === 'pull_request' && action === 'reopened') return 'pullRequestReopened';
  if (parsed.event === 'pull_request_review' && action === 'submitted') return 'pullRequestReviewSubmitted';
  if (parsed.event === 'pull_request_review' && action === 'edited') {
    const review = object(parsed.payload.review);
    return string(review?.state)?.toLowerCase() === 'changes_requested' &&
      editedRequestChangesVerdict(parsed.payload, review)
      ? 'pullRequestReviewSubmitted'
      : undefined;
  }
  return undefined;
}

/** A body edit that leaves a Factory request-changes verdict on the post. */
function editedRequestChangesVerdict(payload: Record<string, unknown>, post: unknown): boolean {
  return object(object(payload.changes)?.body) !== undefined && requestsChangesVerdict(string(object(post)?.body));
}

/**
 * Canonical source keys (`github-issue:N`, `github-pr:N`) do not identify a
 * repository, so a project linked to several repositories could bind repo A's
 * event to repo B's same-numbered card. The card's intake-stamped URL is
 * authoritative; the intake-stamped `githubRepositoryId` covers URL-less
 * cards. A card with neither signal cannot be attributed by number alone.
 */
const MAX_STALE_RULE_ATTEMPTS = 3;

export function cardBelongsToRepository(item: Card, repositoryId: number, repositoryFullName: string): boolean {
  const url = item.externalSource?.url;
  if (url) {
    const match = /^https?:\/\/[^/]+\/(.+)\/(?:issues|pull)\/\d+(?:[/?#]|$)/.exec(url);
    if (match && match[1] === repositoryFullName) return true;
  }
  // A renamed repository leaves the old owner/name in the card URL, so a URL
  // mismatch still defers to the stable intake-stamped repository id.
  return item.workItem.metadata?.githubRepositoryId === repositoryId;
}

function canonicalSourceKey(kind: 'issue' | 'pull-request', itemNumber: number): string {
  return kind === 'issue' ? `github-issue:${itemNumber}` : `github-pr:${itemNumber}`;
}

function legacySourceKey(repositoryId: number, kind: 'issue' | 'pull-request', itemNumber: number): string {
  return `github:${repositoryId}:${kind}:${itemNumber}`;
}

/**
 * The head branch of a pull request pushed to the repository itself. A fork's branch lives in
 * another repository, so its name says nothing about which card wrote it — anyone could name a
 * fork branch after a card. A payload without `head.repo` (rebuilt from polled state) is the
 * base repository's own record and keeps its branch.
 */
function sameRepositoryHeadBranch(pullRequest: Record<string, unknown> | undefined, repositoryId: number) {
  const head = object(pullRequest?.head);
  if (head && 'repo' in head && number(object(head.repo)?.id) !== repositoryId) return undefined;
  return string(head?.ref);
}

/**
 * The repository a Dependabot alert card's alert was raised in: the one in its alert URL, or the
 * one the alert sync recorded on the card. Such a card has no issue URL and no repository id.
 */
function dependabotAlertRepository(item: Card): string | undefined {
  if (item.externalSource?.type !== 'dependabot-alert') return undefined;
  const match = /^https?:\/\/[^/]+\/(.+)\/security\/dependabot\/\d+(?:[/?#]|$)/.exec(item.externalSource.url ?? '');
  return match?.[1] ?? string(item.workItem.metadata?.repository);
}

/** A card attributed to a different repository than the pull request's. */
function cardInOtherRepository(item: Card, repositoryId: number, repositoryFullName: string): boolean {
  const alertRepository = dependabotAlertRepository(item);
  if (alertRepository !== undefined) return alertRepository.toLowerCase() !== repositoryFullName.toLowerCase();
  const attributed =
    /^https?:\/\/[^/]+\/.+\/(?:issues|pull)\/\d+(?:[/?#]|$)/.test(item.externalSource?.url ?? '') ||
    typeof item.workItem.metadata?.githubRepositoryId === 'number';
  return attributed && !cardBelongsToRepository(item, repositoryId, repositoryFullName);
}

/**
 * The work item a pull request's head branch belongs to: a session of the item checked it out,
 * or it is the item's own branch name, which covers pull requests opened from a session that
 * only follows the card (no session on the card holds the branch, and no provenance was
 * recorded). Only a single match counts; two cards claiming one branch name neither.
 */
function branchAuthoringItem(
  items: readonly Card[],
  headBranch: string | undefined,
  repositoryId: number,
  repositoryFullName: string,
): Card | undefined {
  if (!headBranch) return undefined;
  const matches = items.filter(
    item =>
      item.externalSource?.type !== 'pull-request' &&
      !cardInOtherRepository(item, repositoryId, repositoryFullName) &&
      (Object.values(item.sessions).some(session => session.branch === headBranch) ||
        workItemBranch({
          id: item.id,
          source: workItemBranchSource(item.externalSource),
          metadata: item.workItem.metadata,
        }) === headBranch),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Every source a card for this issue or pull request may be filed under. */
export function githubItemSources(
  repositoryId: number,
  kind: 'issue' | 'pull-request',
  itemNumber: number,
): ExternalWorkItemSource[] {
  return [canonicalSourceKey(kind, itemNumber), legacySourceKey(repositoryId, kind, itemNumber)].map(externalId => ({
    integrationId: 'github',
    type: kind,
    externalId,
  }));
}

/**
 * The pull request source an issue card carries for this repository's pull request, when it was
 * attached to the card rather than filed on a card of its own.
 */
export function attachedPullRequestSource(
  item: Card,
  repositoryId: number,
  repositoryFullName: string,
  pullRequestNumber: number,
): WorkItemSourceRow | undefined {
  if (item.externalSource?.type === 'pull-request') return undefined;
  return pullRequestSources(item).find(source =>
    isRepositoryPullRequest(source, repositoryId, repositoryFullName, pullRequestNumber),
  );
}

function provenanceTarget(repositoryId: number, pullRequestNumber: number): string {
  return `factory-pr-provenance:${repositoryId}:${pullRequestNumber}`;
}

function workItemSource(item: Card) {
  if (!item.externalSource) return 'manual' as const;
  return item.externalSource.type === 'pull-request' ? ('github-pr' as const) : ('github-issue' as const);
}

function workItemSourceKey(item: Card): string | null {
  return item.externalSource?.externalId ?? null;
}

// Throws on a failed lookup: callers writing permanent state must retry, not
// record the failure as distrust.
export async function trustedCollaborator(
  github: Pick<GithubRulesIntegration, 'getRepositoryCollaboratorPermission'>,
  input: { installationId: number; repository: string; login: string },
): Promise<boolean> {
  const permission = await github.getRepositoryCollaboratorPermission(
    input.installationId,
    input.repository,
    input.login,
  );
  return permission !== undefined && TRUSTED_PERMISSIONS.has(permission);
}

// Terminal cards leave the reconcile loop below, so the ones that got there before author
// trust was recorded have no other path to an answer.
function authorAwaitingTrust(item: Card, repository: ReconcileRepository): string | undefined {
  const metadata = { ...item.workItem.metadata, ...item.metadata };
  if (typeof metadata.author !== 'string' || metadata.authorTrusted !== undefined) return undefined;
  const tracked = reconcilablePullRequestNumber(item, repository) ?? reconcilableIssueNumber(item, repository);
  if (tracked === undefined) return undefined;
  // A canonical key with no URL names no repository, and the pull request matcher takes it anyway.
  // Asking GitHub about the wrong repository of a multi-repository project would record a wrong answer.
  const unattributed =
    !item.externalSource?.url && /^github-(?:pr|issue):\d+$/.test(item.externalSource?.externalId ?? '');
  if (unattributed && metadata.githubRepositoryId !== repository.id) return undefined;
  return metadata.author;
}

export function sweepTrustLookup(
  github: GithubRulesIntegration,
  repository: ReconcileRepository,
): (login: string) => Promise<boolean> {
  const cache = new Map<string, boolean>();
  return async login => {
    const cached = cache.get(login);
    if (cached !== undefined) return cached;
    const trusted = await trustedCollaborator(github, {
      installationId: repository.installationId,
      repository: repository.fullName,
      login,
    });
    cache.set(login, trusted);
    return trusted;
  };
}

async function githubActor(
  github: GithubRulesIntegration,
  input: { installationId: number; repository: string; login: string; factoryAuthored: boolean; human: boolean },
): Promise<FactoryRuleActor> {
  // The actor bit is recomputed on every event, so a failed lookup can read
  // untrusted for this one delivery instead of failing the ingest.
  const trusted = await trustedCollaborator(github, input).catch(() => false);
  return { type: 'github', login: input.login, trusted, factoryAuthored: input.factoryAuthored, human: input.human };
}

interface FactoryPullRequestProvenanceData {
  kind: 'factory-pr-provenance';
  workItemId: string;
}

function pullRequestProvenance(
  data: Record<string, unknown> | undefined,
  factoryProjectId: string,
): FactoryPullRequestProvenanceData | null {
  if (!data || data.kind !== 'factory-pr-provenance' || typeof data.workItemId !== 'string') return null;
  // Provenance proves which Factory *project's* run authored the PR. A row
  // written by a sibling project in the same org — or a legacy row without the
  // project stamp — fails closed here: honoring it would brand the PR
  // Factory-authored in a project that never touched it, and auto-start a
  // review that checks out and executes the PR there.
  if (data.factoryProjectId !== factoryProjectId) return null;
  return { kind: 'factory-pr-provenance', workItemId: data.workItemId };
}

export interface GithubRulesIntegration {
  intakeRepositoryName?(installationId: number, repositoryId: number): Promise<string | undefined>;
  readonly rules: GithubEventRules;
  readonly slug?: string;
  /**
   * Factory's own GitHub login, used to ignore its own writes. Optional because
   * not every integration can name itself; when absent, self-recognition falls
   * back to the configured slug and, failing that, to content Factory stamps
   * itself (see `FACTORY_TRIAGE_COMMENT_MARKER`).
   */
  readonly identity?: GithubAppIdentity;
  getRepositoryCollaboratorPermission(
    installationId: number,
    repoFullName: string,
    username: string,
  ): Promise<GithubRepositoryPermission | undefined>;
}

export interface GithubRulesOptions {
  github: GithubRulesIntegration;
  sourceControl: SourceControlStorageHandle;
  /** Integration-scoped storage; provenance rows are validated at read. */
  integrationStorage: IntegrationStorageHandle;
  projects: FactoryProjectsStorage;
  storage: WorkItemsStorage;
  intake: Pick<IntakeStorage, 'getConfig'>;
  configVersion: string;
  /** The code boards, or the per-project source so a project's stored boards run its cards. */
  boards: BoardRegistry | ProjectBoardSource;
  /** Hands a push to a linked repository off for an environment build. */
  onRepositoryPush?: IntegrationHooks['onRepositoryPush'];
  /**
   * Tells which items intake turned away (Not routed). A label or assignee change to one of them
   * runs intake again; without it, a change to an issue with no card does nothing.
   */
  notRouted?: NotRoutedLookup;
}

/** Identity under which label and assignee syncs are recorded. */
const CARD_SYNC_USER_ID = 'factory-rule-dispatcher';

const PULL_REQUEST_UPDATE_ACTIONS = new Set(['labeled', 'unlabeled', 'assigned', 'unassigned']);

type CardSyncHandler = (
  parsed: ParsedGithubWebhook,
  repositoryId: number,
  repositoryName: string,
  project: ExternalRepositoryProjectTarget,
) => Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }>;

/**
 * Whether a login is Factory itself. Prefers the resolved identity, which is
 * observed from Factory's own writes, and falls back to the configured slug.
 */
export function isFactoryGithubLogin(
  github: Pick<GithubRulesIntegration, 'identity' | 'slug'>,
  login: string | null | undefined,
): boolean {
  if (github.identity?.known) return github.identity.matches(login);
  const slug = github.slug?.trim();
  if (!slug || !login) return false;
  return login.toLowerCase() === `${slug.toLowerCase()}[bot]`;
}

export class GithubRules {
  constructor(private readonly options: GithubRulesOptions) {}

  /** Brings the project's boards up to date, so the sync reads below see its stored boards. */
  async loadBoards(scope: StoredBoardScope): Promise<void> {
    await toBoardSource(this.options.boards).load(scope);
  }

  /** The project's loaded boards; {@link loadBoards} runs before an event is handled. */
  #boards(scope: StoredBoardScope): BoardRegistry {
    return toBoardSource(this.options.boards).forProject(scope);
  }

  /**
   * Whether a login is Factory itself. Prefers the resolved identity, which is
   * observed from Factory's own writes, and falls back to the configured slug.
   * An unset slug must not silently answer "not Factory" — that is what
   * disabled every self-loop guard.
   */
  #isFactoryLogin(login: string | undefined): boolean {
    return isFactoryGithubLogin(this.options.github, login);
  }

  #factoryMentionTarget(): string | undefined {
    const identity = this.options.github.identity;
    if (identity?.known) return identity.login;
    const slug = this.options.github.slug?.trim();
    return slug ? `${slug.toLowerCase()}[bot]` : undefined;
  }

  /**
   * `labeled` / `unlabeled` refresh the card's label metadata, then hand what changed to the card's
   * routes as a `work_item.updated` event. Only routes naming the event move the card.
   */
  async #syncIssueLabels(
    parsed: ParsedGithubWebhook,
    repositoryId: number,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const issue = object(parsed.payload.issue);
    const issueNumber = issue?.pull_request === undefined ? number(issue?.number) : undefined;
    if (!issueNumber) return { status: 'ignored' };
    const found = await this.#relatedItem(
      project.orgId,
      project.factoryProjectId,
      repositoryId,
      repositoryName,
      issueNumber,
      undefined,
      undefined,
      null,
    );
    if (!found) return this.#intakeIfNotRouted(parsed, repositoryId, repositoryName, project, issueNumber);
    if (found.externalSource?.type !== 'issue') return { status: 'ignored' };
    const labels = labelNames(issue?.labels);
    const before = cardLabels(found);
    // GitHub can deliver webhooks out of order (a removal before the add it undoes): drop payloads
    // older than the last applied one, as for assignees. Equal timestamps (one-second resolution) still apply.
    const updatedAt = string(issue?.updated_at);
    const payloadTime = timestamp(updatedAt);
    const storedTime = timestamp(found.workItem.metadata?.githubLabelsUpdatedAt);
    if (payloadTime !== undefined && storedTime !== undefined && payloadTime < storedTime) {
      return { status: 'ignored' };
    }
    const advancesTime = payloadTime !== undefined && (storedTime === undefined || payloadTime > storedTime);
    if (sameLabels(before, labels) && !advancesTime) return { status: 'ignored' };
    // Queued before the labels are recorded: if queueing fails, a redelivery still sees the change.
    const queued = await this.#commitUpdate(
      parsed,
      repositoryName,
      project,
      found,
      updateEventFacts('work_item.updated', { labels: listChange(before, labels) }),
    );
    if (queued === 'ignored') return { status: 'ignored' };
    try {
      await this.options.storage.syncCard({
        orgId: found.orgId,
        id: found.id,
        userId: CARD_SYNC_USER_ID,
        patch: { metadata: { labels, ...(payloadTime !== undefined ? { githubLabelsUpdatedAt: updatedAt } : {}) } },
        expectedSourceRevision: primarySource(found)?.revision,
      });
    } catch (error) {
      // The card changed under us (a run wrote it, or a concurrent delivery won). The next
      // delivery or reconcile pass carries the same labels, so drop this one instead of 5xx-ing.
      if (!(error instanceof WorkItemUpdateConflictError)) throw error;
    }
    return { status: 'committed' };
  }

  /**
   * Hands a label or assignee change to the card's routes. A change Factory made itself is the
   * card's own session's, held until its run ends.
   */
  async #commitUpdate(
    parsed: ParsedGithubWebhook,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
    item: Card,
    event: BoardEventFacts | undefined,
  ): Promise<CardUpdateStatus> {
    const installationId = number(object(parsed.payload.installation)?.id);
    const login = string(object(parsed.payload.sender)?.login);
    if (!installationId || !login || !event) return 'unchanged';
    const fromCardSession = this.#isFactoryLogin(login);
    const actor = await githubActor(this.options.github, {
      installationId,
      repository: repositoryName,
      login,
      factoryAuthored: fromCardSession,
      human: string(object(parsed.payload.sender)?.type) === 'User',
    });
    const status = await commitCardUpdate(this.options.storage, {
      orgId: project.orgId,
      factoryProjectId: project.factoryProjectId,
      item,
      ingress: { identity: `${installationId}:${parsed.deliveryId}` },
      actor: { ...actor },
      // A pull request update carries who made it: run approval reads the actor, not the author.
      // Factory's own app is never a collaborator; its authorship is its trust signal.
      event: isPullRequestEvent(event.type)
        ? { ...event, actorTrusted: actor.type === 'github' && (actor.trusted || actor.factoryAuthored) }
        : event,
      fromCardSession,
    });
    return status;
  }

  /**
   * `assigned` / `unassigned` mirror the issue's full assignee list onto an existing issue card,
   * then hand what changed to the card's routes as a `work_item.updated` event. No card is created.
   */
  async #syncIssueAssignees(
    parsed: ParsedGithubWebhook,
    repositoryId: number,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const issue = object(parsed.payload.issue);
    const issueNumber = issue?.pull_request === undefined ? number(issue?.number) : undefined;
    if (!issueNumber) return { status: 'ignored' };
    const item = await this.#relatedItem(
      project.orgId,
      project.factoryProjectId,
      repositoryId,
      repositoryName,
      issueNumber,
      undefined,
      undefined,
      null,
    );
    if (!item) return this.#intakeIfNotRouted(parsed, repositoryId, repositoryName, project, issueNumber);
    if (item.externalSource?.type !== 'issue') return { status: 'ignored' };
    const assignees = actorLogins(issue?.assignees);
    // GitHub can deliver webhooks out of order; drop payloads older than the last applied one.
    // Timestamps have one-second resolution, so equal timestamps still apply.
    const updatedAt = string(issue?.updated_at);
    const payloadTime = timestamp(updatedAt);
    const storedTime = timestamp(item.workItem.metadata?.githubAssigneesUpdatedAt);
    if (payloadTime !== undefined && storedTime !== undefined && payloadTime < storedTime) {
      return { status: 'ignored' };
    }
    // A newer payload with unchanged assignees still advances the stored time, so a delayed older
    // payload cannot slip in behind it.
    const advancesTime = payloadTime !== undefined && (storedTime === undefined || payloadTime > storedTime);
    if (sameStrings(item.workItem.metadata?.assignees, assignees) && !advancesTime) return { status: 'ignored' };
    // Queued before the assignees are recorded: if queueing fails, a redelivery still sees the change.
    const queued = await this.#commitUpdate(
      parsed,
      repositoryName,
      project,
      item,
      updateEventFacts('work_item.updated', {
        assignees: listChange(stringList(item.workItem.metadata?.assignees), assignees),
      }),
    );
    if (queued === 'ignored') return { status: 'ignored' };
    try {
      await this.options.storage.syncCard({
        orgId: item.orgId,
        id: item.id,
        userId: CARD_SYNC_USER_ID,
        patch: {
          metadata: {
            assignees,
            ...(payloadTime !== undefined ? { githubAssigneesUpdatedAt: updatedAt } : {}),
          },
        },
        expectedSourceRevision: primarySource(item)?.revision,
      });
    } catch (error) {
      // A concurrent write won; nothing reconciles issue-card assignees, so they stay as the
      // winner left them until the next assigned/unassigned delivery for this issue.
      if (!(error instanceof WorkItemUpdateConflictError)) throw error;
    }
    return { status: 'committed' };
  }

  /** A reopened pull request reads open again on every card that holds it; clearing the sweep's settled stamp lets a later close replay. */
  async #syncReopenedPullRequest(
    parsed: ParsedGithubWebhook,
    repositoryId: number,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
  ): Promise<{ status: 'ignored' | 'committed' }> {
    const pullRequest = object(parsed.payload.pull_request);
    const pullRequestNumber = number(pullRequest?.number);
    if (!pullRequestNumber) return { status: 'ignored' };
    const card = await this.#relatedItem(
      project.orgId,
      project.factoryProjectId,
      repositoryId,
      repositoryName,
      undefined,
      pullRequestNumber,
      undefined,
      null,
    );
    if (!card) return { status: 'ignored' };
    const open = { state: 'open', merged: false, draft: boolean(pullRequest?.draft) ?? false };
    const shared = await this.options.storage.listShared({
      orgId: project.orgId,
      factoryProjectId: project.factoryProjectId,
    });
    const holders = [
      card,
      ...shared.filter(
        item => item.id !== card.id && attachedPullRequestSource(item, repositoryId, repositoryName, pullRequestNumber),
      ),
    ];
    const reopened = await Promise.all(
      holders.map(holder => this.#reopenPullRequestOn(holder, repositoryId, repositoryName, pullRequestNumber, open)),
    );
    return { status: reopened.some(Boolean) ? 'committed' : 'ignored' };
  }

  async #reopenPullRequestOn(
    card: Card,
    repositoryId: number,
    repositoryName: string,
    pullRequestNumber: number,
    open: { state: string; merged: boolean; draft: boolean },
  ): Promise<boolean> {
    const attached = attachedPullRequestSource(card, repositoryId, repositoryName, pullRequestNumber);
    if (attached) {
      if (attached.state !== 'closed') return false;
      await this.options.storage.syncWorkItemSource({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        provider: attached.provider,
        externalId: attached.externalId,
        patch: { state: 'open', metadata: open },
      });
      return true;
    }
    if (card.externalSource?.type !== 'pull-request') return false;
    const metadata = { ...card.workItem.metadata, ...card.metadata };
    if (metadata.state !== 'closed') return false;
    const updated = await this.options.storage.syncCard({
      orgId: card.orgId,
      id: card.id,
      userId: CARD_SYNC_USER_ID,
      patch: {
        metadata: {
          ...open,
          ...(metadata[FACTORY_PULL_REQUEST_RECONCILIATION_KEY] === undefined
            ? {}
            : { [FACTORY_PULL_REQUEST_RECONCILIATION_KEY]: null }),
        },
      },
    });
    return Boolean(updated);
  }

  /**
   * A label or assignee added to or removed from a pull request, handed to the routes of the card it
   * belongs to as `pull_request.updated`, on the pull request's own card or the issue card it is
   * attached to. GitHub names the one label or assignee that changed.
   */
  async #pullRequestUpdate(
    parsed: ParsedGithubWebhook,
    repositoryId: number,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const pullRequestNumber = number(object(parsed.payload.pull_request)?.number);
    if (!pullRequestNumber) return { status: 'ignored' };
    const action = string(parsed.payload.action);
    const name =
      action === 'labeled' || action === 'unlabeled'
        ? string(object(parsed.payload.label)?.name)
        : string(object(parsed.payload.assignee)?.login);
    if (!name) return { status: 'ignored' };
    const item = await this.#relatedItem(
      project.orgId,
      project.factoryProjectId,
      repositoryId,
      repositoryName,
      undefined,
      pullRequestNumber,
      undefined,
      null,
    );
    // A pull request intake turned away arrives again, now that it may match a board's rule.
    if (!item)
      return this.#intakeIfNotRouted(parsed, repositoryId, repositoryName, project, pullRequestNumber, 'pull-request');
    const ownCard = item.externalSource?.type === 'pull-request';
    const attached = ownCard
      ? undefined
      : attachedPullRequestSource(item, repositoryId, repositoryName, pullRequestNumber);
    if (!ownCard && !attached) return { status: 'ignored' };
    const labelChange = action === 'labeled' || action === 'unlabeled';
    const delta =
      action === 'labeled' || action === 'assigned' ? { added: [name], removed: [] } : { added: [], removed: [name] };
    if (attached) {
      const event = updateEventFacts('pull_request.updated', labelChange ? { labels: delta } : { assignees: delta });
      // `pullRequest.trusted` is the attached pull request's author, never whoever labelled it.
      const queued = await this.#commitUpdate(
        parsed,
        repositoryName,
        project,
        item,
        event && {
          ...event,
          pullRequest: attached.externalId,
          pullRequestTrusted: trustedPullRequestSource(item, attached),
          pullRequestWorking: worksOnPullRequest(item, repositoryId, repositoryName, pullRequestNumber),
        },
      );
      return { status: queued === 'committed' || queued === 'replayed' ? 'committed' : 'ignored' };
    }
    // The pull request is the card's source: record its current labels and assignees on the card,
    // so routes reading `item.labels` or `item.assignees` see them, and hand over what changed.
    const pullRequest = object(parsed.payload.pull_request);
    const before = { labels: cardLabels(item), assignees: stringList(item.workItem.metadata?.assignees) };
    const applied = (list: string[]) =>
      delta.added.length ? [...list, ...delta.added] : list.filter(entry => entry.toLowerCase() !== name.toLowerCase());
    const after = {
      labels: Array.isArray(pullRequest?.labels)
        ? labelNames(pullRequest.labels)
        : labelChange
          ? applied(before.labels)
          : before.labels,
      assignees: Array.isArray(pullRequest?.assignees)
        ? actorLogins(pullRequest.assignees)
        : labelChange
          ? before.assignees
          : applied(before.assignees),
    };
    const event = updateEventFacts('pull_request.updated', {
      labels: listChange(before.labels, after.labels),
      assignees: listChange(before.assignees, after.assignees),
    });
    const queued = await this.#commitUpdate(
      parsed,
      repositoryName,
      project,
      item,
      event && { ...event, pullRequestTrusted: authorTrusted(item.metadata), pullRequestWorking: true },
    );
    // Queued before the new lists are recorded: if queueing fails, a redelivery still sees the change.
    if (queued === 'ignored') return { status: 'ignored' };
    try {
      await this.options.storage.syncCard({
        orgId: item.orgId,
        id: item.id,
        userId: CARD_SYNC_USER_ID,
        patch: { metadata: { labels: after.labels, assignees: after.assignees } },
        expectedSourceRevision: primarySource(item)?.revision,
      });
    } catch (error) {
      if (!(error instanceof WorkItemUpdateConflictError)) throw error;
    }
    return { status: queued === 'unchanged' ? 'ignored' : 'committed' };
  }

  /** `issues` and `pull_request` actions that are not rule events but still update an existing card. */
  #cardSyncHandler(parsed: ParsedGithubWebhook): CardSyncHandler | undefined {
    const action = string(parsed.payload.action);
    if (parsed.event === 'pull_request') {
      if (action === 'reopened') return (...args) => this.#syncReopenedPullRequest(...args);
      return PULL_REQUEST_UPDATE_ACTIONS.has(action ?? '') ? (...args) => this.#pullRequestUpdate(...args) : undefined;
    }
    if (parsed.event !== 'issues') return undefined;
    switch (action) {
      case 'labeled':
      case 'unlabeled':
        return (...args) => this.#syncIssueLabels(...args);
      case 'assigned':
      case 'unassigned':
        return (...args) => this.#syncIssueAssignees(...args);
      default:
        return undefined;
    }
  }

  /**
   * An issue with no card changed labels or assignees. If intake turned it away (Not routed), it
   * runs intake again the way a new issue does, so a rule naming the label can now take it.
   */
  async #intakeIfNotRouted(
    parsed: ParsedGithubWebhook,
    repositoryId: number,
    repositoryName: string,
    project: ExternalRepositoryProjectTarget,
    itemNumber: number,
    kind: 'issue' | 'pull-request' = 'issue',
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const installationId = number(object(parsed.payload.installation)?.id);
    const login = string(object(parsed.payload.sender)?.login);
    const scope = { orgId: project.orgId, factoryProjectId: project.factoryProjectId };
    const item = object(kind === 'issue' ? parsed.payload.issue : parsed.payload.pull_request);
    if (
      !installationId ||
      !login ||
      // A closed item's Not routed record stays until it's filed; a label on it never files it.
      string(item?.state) !== 'open' ||
      // Intake records a card-less item under the key its rule files it with (see `githubSourceKey`).
      !(await this.options.notRouted?.isNotRouted(scope, legacySourceKey(repositoryId, kind, itemNumber)))
    ) {
      return { status: 'ignored' };
    }
    const opened = openedByAuthor(parsed, item);
    if (!opened) return { status: 'ignored' };
    const event = kind === 'issue' ? 'issueOpened' : 'pullRequestOpened';
    return this.#ingestProject(
      opened.arrival,
      event,
      installationId,
      repositoryId,
      repositoryName,
      opened.login,
      project,
    );
  }

  /**
   * `orgIds`, when given, limits the event to those orgs' projects: the orgs
   * whose GitHub app the event came through.
   */
  async ingest(
    parsed: ParsedGithubWebhook,
    options: { orgIds?: readonly string[] } = {},
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    try {
      const result = await this.#ingest(parsed, options.orgIds);
      recordIntakeEvent('github', result.status);
      return result;
    } catch (error) {
      recordIntakeEvent('github', 'error');
      throw error;
    }
  }

  async #ingest(
    parsed: ParsedGithubWebhook,
    orgIds: readonly string[] | undefined,
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const event = eventName(parsed);
    const repository = object(parsed.payload.repository);
    const installationId = number(object(parsed.payload.installation)?.id);
    const repositoryId = number(repository?.id);
    const repositoryName = string(repository?.full_name);
    const login = string(object(parsed.payload.sender)?.login);
    if (parsed.event === 'push' && installationId && repositoryId) {
      await this.#handOffPush(parsed, installationId, repositoryId, orgIds);
      return { status: 'ignored' };
    }
    if (!installationId || !repositoryId || !repositoryName || !login) return { status: 'ignored' };
    const cardSync = this.#cardSyncHandler(parsed);
    const handle = event
      ? async (project: ExternalRepositoryProjectTarget) => {
          // A reopened pull request reads open again on its cards before its routes see it.
          const synced = cardSync ? await cardSync(parsed, repositoryId, repositoryName, project) : undefined;
          const result = await this.#ingestProject(
            parsed,
            event,
            installationId,
            repositoryId,
            repositoryName,
            login,
            project,
          );
          return result.status === 'ignored' && synced?.status === 'committed' ? synced : result;
        }
      : cardSync
        ? (project: ExternalRepositoryProjectTarget) => cardSync(parsed, repositoryId, repositoryName, project)
        : undefined;
    if (!handle) return { status: 'ignored' };

    const projects = await this.#projectsFor(installationId, repositoryId, orgIds);
    if (projects.length === 0) return { status: 'ignored' };
    const results = [];
    for (const project of projects) {
      await this.loadBoards(project);
      results.push(await handle(project));
    }
    if (results.some(result => result.status === 'committed')) return { status: 'committed' };
    if (results.some(result => result.status === 'replayed')) return { status: 'replayed' };
    return results[0] ?? { status: 'ignored' };
  }

  async #projectsFor(
    installationId: number,
    repositoryId: number,
    orgIds: readonly string[] | undefined,
  ): Promise<ExternalRepositoryProjectTarget[]> {
    const projects = await this.options.sourceControl.projectRepositories.listByExternalRepository({
      installationExternalId: String(installationId),
      repositoryExternalId: String(repositoryId),
    });
    return orgIds ? projects.filter(project => orgIds.includes(project.orgId)) : projects;
  }

  /**
   * A push is not a work-item event; it only reaches the environment build
   * hand-off, once per project the repository is linked to. The hook decides
   * whether the project builds on push.
   */
  async #handOffPush(
    parsed: ParsedGithubWebhook,
    installationId: number,
    repositoryId: number,
    orgIds: readonly string[] | undefined,
  ): Promise<void> {
    const onRepositoryPush = this.options.onRepositoryPush;
    const ref = string(parsed.payload.ref);
    const defaultBranch = string(object(parsed.payload.repository)?.default_branch);
    if (!onRepositoryPush || !ref || !defaultBranch) return;
    const projects = await this.#projectsFor(installationId, repositoryId, orgIds);
    for (const project of projects) {
      onRepositoryPush({
        orgId: project.orgId,
        factoryProjectId: project.factoryProjectId,
        projectRepository: {
          id: project.projectRepository.id,
          inEnvironment: project.projectRepository.inEnvironment,
        },
        ref,
        defaultBranch,
      });
    }
  }

  async ingestObservation(
    parsed: ParsedGithubWebhook,
    project: ExternalRepositoryProjectTarget,
    repositoryId: number,
    repositoryName: string,
    installationId: number,
    snapshot: boolean,
    currentOpening?: ReconcileIssueState,
  ) {
    await this.loadBoards(project);
    const event = eventName(parsed);
    const sync = this.#cardSyncHandler(parsed);
    const synced = await sync?.(parsed, repositoryId, repositoryName, project);
    if (!event) return synced ?? { status: 'ignored' as const };
    const login = string(object(parsed.payload.sender)?.login) ?? '__unknown__';
    const result = await this.#ingestProject(
      parsed,
      event,
      installationId,
      repositoryId,
      repositoryName,
      login,
      project,
      snapshot,
      currentOpening,
    );
    return result.status === 'ignored' && synced?.status === 'committed' ? synced : result;
  }

  async #ingestProject(
    parsed: ParsedGithubWebhook,
    event: FactoryGithubEventName,
    installationId: number,
    repositoryId: number,
    repositoryName: string,
    login: string,
    project: ExternalRepositoryProjectTarget,
    snapshot = false,
    currentOpening?: ReconcileIssueState,
  ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> {
    const factoryProject = await this.options.projects.get({
      orgId: project.orgId,
      id: project.factoryProjectId,
    });
    if (!factoryProject) return { status: 'missing' };
    const issue = object(parsed.payload.issue);
    const issueComment = object(parsed.payload.comment);
    const changes = object(parsed.payload.changes);
    // A comment on a PR carries the PR under `issue` (with `pull_request` set)
    // and has no `pull_request` payload of its own. Read the PR from `issue` in
    // that case so provenance and `context.pullRequest` behave as they do for
    // every other PR event, and so the number is never treated as an issue's.
    const commentOnPullRequest = object(parsed.payload.issue)?.pull_request !== undefined;
    const pullRequest = object(parsed.payload.pull_request) ?? (commentOnPullRequest ? issue : undefined);
    const issueNumber = commentOnPullRequest ? undefined : number(issue?.number);
    const pullRequestNumber = number(pullRequest?.number);
    const provenance = pullRequestNumber
      ? pullRequestProvenance(
          (
            await this.options.integrationStorage.subscriptions.listByTarget(
              provenanceTarget(repositoryId, pullRequestNumber),
              { status: 'active' },
            )
          ).find(
            subscription =>
              subscription.orgId === project.orgId && subscription.data?.factoryProjectId === project.factoryProjectId,
          )?.data,
          project.factoryProjectId,
        )
      : null;
    // Re-review events target the PR's own Review card, not the Work item that
    // provenance would otherwise bind the event to. For review_requested the
    // sender is whoever clicked re-request, so a Factory-authored PR must not
    // brand a human requester as factory-authored.
    const reviewRequested = event === 'pullRequestReviewRequested';
    const reviewCommand =
      event === 'pullRequestCommentCreated'
        ? parseFactoryReviewCommand(string(issueComment?.body), this.#factoryMentionTarget())
        : undefined;
    const reviewEntryRequested = reviewRequested || reviewCommand !== undefined;
    // Provenance proves the *pull request* came from Factory, which is not the
    // same as the sender of this event. For events where the sender is whoever
    // reacted to the PR — re-requesting review, commenting, submitting a review
    // — branding them from provenance would mark every human and every review
    // bot as Factory. Only the app login identifies Factory for those.
    const senderIsResponder =
      reviewRequested || event === 'pullRequestCommentCreated' || event === 'pullRequestReviewSubmitted';
    const reReviewEvent = reviewEntryRequested || event === 'pullRequestUpdated';
    const requestedReviewer = string(object(parsed.payload.requested_reviewer)?.login);
    const pullRequestAuthor = string(object(pullRequest?.user)?.login);
    const pullRequestFactoryAuthored = provenance !== null || this.#isFactoryLogin(pullRequestAuthor);
    const resolvedItem = await this.#relatedItem(
      project.orgId,
      project.factoryProjectId,
      repositoryId,
      repositoryName,
      issueNumber,
      pullRequestNumber,
      sameRepositoryHeadBranch(pullRequest, repositoryId),
      reReviewEvent ? null : provenance,
      senderIsResponder && !reviewEntryRequested,
    );
    // A delayed opening must not re-file a card that already reflects later events.
    if (currentOpening && resolvedItem) return { status: 'ignored' };
    if (
      event === 'issueOpened' &&
      !resolvedItem &&
      !(await githubIssueIntakeSelected(this.options.intake, project.orgId, repositoryName))
    ) {
      return { status: 'ignored' };
    }
    // A review-entry request must never treat a branch-matched authoring Work
    // card as the PR's Review card. A missing Review card is materialized below.
    const matchedItem =
      reviewEntryRequested &&
      resolvedItem?.externalSource?.type !== 'pull-request' &&
      !(
        resolvedItem &&
        pullRequestNumber &&
        attachedPullRequestSource(resolvedItem, repositoryId, repositoryName, pullRequestNumber)
      )
        ? undefined
        : resolvedItem;
    // An issue or pull request reopened with no card is filed as if its author had just opened it.
    const reopenedItem = event === 'issueReopened' ? issue : event === 'pullRequestReopened' ? pullRequest : undefined;
    if (reopenedItem && !resolvedItem && string(reopenedItem.state) === 'open') {
      const opened = openedByAuthor(parsed, reopenedItem);
      if (!opened) return { status: 'ignored' };
      return this.#ingestProject(
        opened.arrival,
        event === 'issueReopened' ? 'issueOpened' : 'pullRequestOpened',
        installationId,
        repositoryId,
        repositoryName,
        opened.login,
        project,
      );
    }
    const intake = intakeTarget(this.#boards(project));
    const actor =
      snapshot && (login === '__unknown__' || event !== 'issueOpened')
        ? { type: 'github' as const, login, trusted: false, factoryAuthored: false, human: false }
        : await githubActor(this.options.github, {
            installationId,
            repository: repositoryName,
            login,
            factoryAuthored: !snapshot && ((!senderIsResponder && provenance !== null) || this.#isFactoryLogin(login)),
            // GitHub types every webhook sender. Only `User` is a person: an app or a
            // review bot can hold write access too, so trust alone does not say who wrote it.
            human: string(object(parsed.payload.sender)?.type) === 'User',
          });
    // A marked handoff comment is ignored only when Factory authored it: a
    // human may quote the marker to add an investigation lead, and a custom
    // comment rule must still see it. Recognising the author is therefore the
    // whole guard — when identity cannot be resolved this fails open, and a
    // rule that starts triage on comments would cancel the run that wrote it.
    if (
      actor.type === 'github' &&
      actor.factoryAuthored &&
      (event === 'issueCommentCreated' || event === 'issueCommentEdited') &&
      string(issueComment?.body)?.includes(FACTORY_TRIAGE_COMMENT_MARKER)
    ) {
      return { status: 'ignored' };
    }
    // A pull request seen for the first time is filed on the card it belongs to, when one is
    // on the board: the card that authored it, or the card of the issue it closes.
    const home =
      event === 'pullRequestOpened' && pullRequestNumber
        ? await this.#pullRequestHome({
            orgId: project.orgId,
            factoryProjectId: project.factoryProjectId,
            repositoryId,
            repositoryName,
            pullRequestNumber,
            matchedItem,
            factoryAuthored: pullRequestFactoryAuthored,
            // Only the author's own trust lets a pull request join another card.
            authorTrusted: actor.type === 'github' && actor.trusted && login === pullRequestAuthor,
            body: string(pullRequest?.body),
          })
        : undefined;
    // The card of an issue the pull request closes isn't the pull request's card yet: the
    // project's intake routes decide, when it is filed, whether it joins that card.
    const relatedItem = (home?.reason === 'authored' ? home.card : undefined) ?? matchedItem;
    const pullRequestHome: FactoryPullRequestHome | undefined = home
      ? {
          workItemId: home.card.id,
          reason: home.reason,
          ...(home.alsoCloses.length > 0 ? { alsoCloses: home.alsoCloses } : {}),
        }
      : undefined;
    // One delivery can concern two cards — a merged pull request settles both
    // its own Review card and the Work item that authored it — and every
    // decision a rule returns is committed against a single item, at that
    // item's revision. So the evaluation, not the decision, is what fans out:
    // the rule runs once per bound item, each with its own ingress identity.
    const evaluate = async (
      item: Card | undefined,
      ingressIdentity: string,
      /** Set on the evaluation that files the pull request's own Review card. */
      pullRequestIntake = false,
      attempt = 1,
    ): Promise<{ status: 'ignored' | 'committed' | 'replayed' | 'missing' }> => {
      const context: FactoryGithubRuleContext = {
        tenant: { orgId: project.orgId, projectId: project.factoryProjectId },
        actor,
        ingress: { type: 'github', id: ingressIdentity },
        cause: `github.${event}`,
        causalChain: [],
        configVersion: this.options.configVersion,
        ...(item
          ? {
              item: {
                id: item.id,
                source: workItemSource(item),
                sourceKey: workItemSourceKey(item),
                parentWorkItemId: item.parentWorkItemId,
                title: item.title,
                url: item.externalSource?.url ?? null,
                stages: item.stages,
                workItem: item.workItem,
                acceptedAt: item.acceptedAt,
                metadata: item.metadata,
              },
              board: boardForWorkItem(item),
              itemRevision: item.revision,
              ...rulePhaseField(this.#boards(project), item),
              ...withPullRequestLoop(this.#boards(project), item),
            }
          : {}),
        ...(intake ? { intake } : {}),
        ...(pullRequestIntake ? { pullRequestIntake: true } : {}),
        ...(pullRequestHome ? { pullRequestHome } : {}),
        event,
        deliveryId: parsed.deliveryId,
        factory: { createdAt: factoryProject.createdAt.toISOString() },
        repository: { id: repositoryId, fullName: repositoryName, installationId },
        ...(issueNumber && string(issue?.title) && string(issue?.html_url)
          ? {
              issue: {
                number: issueNumber,
                title: string(issue?.title)!,
                url: string(issue?.html_url)!,
                ...(string(issue?.created_at) ? { createdAt: string(issue?.created_at) } : {}),
                ...(string(issue?.updated_at) ? { updatedAt: string(issue?.updated_at) } : {}),
                assignees: actorLogins(issue?.assignees),
                labels: labelNames(issue?.labels),
                ...(string(object(issue?.user)?.login) ? { author: string(object(issue?.user)?.login) } : {}),
                ...(string(issue?.state) === 'closed' || string(issue?.state) === 'open'
                  ? { state: string(issue?.state) as 'open' | 'closed' }
                  : {}),
                ...(string(issue?.state_reason) ? { stateReason: string(issue?.state_reason) } : {}),
              },
            }
          : {}),
        ...(event === 'issueEdited'
          ? { issueChange: { title: Boolean(object(changes?.title)), body: Boolean(object(changes?.body)) } }
          : {}),
        ...(number(issueComment?.id)
          ? {
              issueComment: {
                id: number(issueComment?.id)!,
                ...(string(issueComment?.body) ? { body: string(issueComment?.body) } : {}),
                ...(string(issueComment?.html_url) ? { url: string(issueComment?.html_url) } : {}),
                ...(string(object(issueComment?.user)?.login)
                  ? { author: string(object(issueComment?.user)?.login) }
                  : {}),
                ...(string(object(issueComment?.user)?.type)
                  ? { authorType: string(object(issueComment?.user)?.type) }
                  : {}),
                ...(string(issueComment?.created_at) ? { createdAt: string(issueComment?.created_at) } : {}),
                ...(string(issueComment?.updated_at) ? { updatedAt: string(issueComment?.updated_at) } : {}),
              },
            }
          : {}),
        ...(pullRequestNumber && string(pullRequest?.title) && string(pullRequest?.html_url)
          ? {
              pullRequest: {
                number: pullRequestNumber,
                title: string(pullRequest?.title)!,
                url: string(pullRequest?.html_url)!,
                ...(string(pullRequest?.created_at) ? { createdAt: string(pullRequest?.created_at) } : {}),
                state: string(pullRequest?.state) === 'closed' ? ('closed' as const) : ('open' as const),
                draft: boolean(pullRequest?.draft) ?? false,
                merged: boolean(pullRequest?.merged) ?? false,
                assignees: actorLogins(pullRequest?.assignees),
                requestedReviewers: actorLogins(pullRequest?.requested_reviewers),
                labels: labelNames(pullRequest?.labels),
                ...(pullRequestAuthor ? { author: pullRequestAuthor } : {}),
                factoryAuthored: pullRequestFactoryAuthored,
                headBranch: string(object(pullRequest?.head)?.ref) ?? '',
                ...(string(object(pullRequest?.head)?.sha)
                  ? { headSha: string(object(pullRequest?.head)?.sha)!.toLowerCase() }
                  : {}),
                baseBranch: string(object(pullRequest?.base)?.ref) ?? '',
              },
            }
          : {}),
        ...(reviewRequested && requestedReviewer
          ? {
              reviewRequest: {
                reviewer: requestedReviewer,
                factoryReviewer: this.#isFactoryLogin(requestedReviewer),
              },
            }
          : {}),
        ...(reviewCommand ? { reviewCommand } : {}),
        ...(object(parsed.payload.review)
          ? {
              review: {
                id: number(object(parsed.payload.review)?.id) ?? 0,
                state: string(object(parsed.payload.review)?.state) ?? 'unknown',
                url: string(object(parsed.payload.review)?.html_url) ?? '',
                ...(string(object(object(parsed.payload.review)?.user)?.login)
                  ? { author: string(object(object(parsed.payload.review)?.user)?.login) }
                  : {}),
                ...(string(object(parsed.payload.review)?.body)
                  ? { body: string(object(parsed.payload.review)?.body) }
                  : {}),
              },
            }
          : {}),
      };
      const boardEvent = boardEventFor(context);
      if (boardEvent) context.boardEvent = boardEvent;

      const ownedByDeployment = deploymentOwnsEvent(
        boardEventHandlers(this.#boards(project), eventBoardId(context), 'github'),
        event,
      );
      const rule = selectEventRule(
        this.options.github.rules,
        boardEventHandlers(this.#boards(project), eventBoardId(context), 'github'),
        event,
      );
      let decision: FactoryRuleDecision | void = undefined;
      let decisions: Record<string, unknown>[] = [];
      let outcome: { status: 'accepted' | 'rejected'; code?: string; reason?: string } = { status: 'accepted' };
      try {
        decision = rule ? await withRuleTimeout(Promise.resolve(rule(Object.freeze(context)))) : undefined;
        if (decision?.type === 'reject') {
          outcome = { status: 'rejected', code: decision.code, reason: decision.reason };
        } else if (decision) {
          if (
            currentOpening &&
            decision.type === 'upsertLinkedWorkItem' &&
            decision.source === 'github-issue' &&
            decision.sourceKey === `github:${repositoryId}:issue:${issueNumber}`
          ) {
            // Refresh only source-derived fields, preserving custom titles and routing.
            decision = {
              ...decision,
              title: decision.title === context.issue?.title ? currentOpening.title : decision.title,
              metadata: {
                ...decision.metadata,
                ...(currentOpening.labels && { labels: currentOpening.labels }),
                ...(currentOpening.assignees && { assignees: currentOpening.assignees }),
              },
            };
          }
          decisions = validateFactoryRuleDecisions([decision]).map(entry => {
            assertFactoryDecisionTarget(entry, this.#boards(project), item ? boardForWorkItem(item) : undefined);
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
              : 'Factory GitHub rule failed.',
        };
      }
      if (ownedByDeployment) decisions = decisions.map(withoutRouteEvent);
      if (!decision && !ownedByDeployment && outcome.status === 'accepted') {
        const routed =
          (await routeEventDecision(context, this.options.storage, {
            orgId: project.orgId,
            factoryProjectId: project.factoryProjectId,
          })) ?? activitySignalFor(context);
        if (routed) decisions = [{ ...routed }];
      }
      if (context.pullRequest) {
        const trusted = githubPullRequestTrusted(context);
        // An unknown actor — a polled or system delivery — vouches for nothing. Factory's own
        // app is never a collaborator, so its authorship is its trust signal, as everywhere else.
        const actorTrusted =
          context.actor.type === 'github' && (context.actor.trusted || context.actor.factoryAuthored);
        const working = githubPullRequestWorking(context);
        decisions = decisions.map(entry => withPullRequestTrust(entry, { trusted, actorTrusted, working }));
      }

      const committed = await this.options.storage.commitRuleEvaluation({
        orgId: project.orgId,
        factoryProjectId: project.factoryProjectId,
        workItemId: item?.id ?? null,
        ingress: { identity: ingressIdentity },
        expectedRevision: item?.revision ?? null,
        actor: { ...actor },
        outcome,
        decisions,
        causalChain: [],
        now: new Date(),
      });
      if (committed.status === 'stale') {
        // The item was written concurrently. Re-read it and run the rule again
        // against the fresh revision; nothing was persisted for this attempt.
        if (attempt >= MAX_STALE_RULE_ATTEMPTS) {
          throw new Error(`Factory GitHub rule evaluation for ${ingressIdentity} kept losing revision races.`);
        }
        const fresh = item ? await this.options.storage.get({ orgId: project.orgId, id: item.id }) : null;
        if (item && !fresh) return { status: 'missing' };
        return evaluate(fresh ?? undefined, ingressIdentity, pullRequestIntake, attempt + 1);
      }
      return { status: committed.status };
    };

    // A push moves the head a recorded review verdict was given on. Recording
    // the new head lets the verdict badge show that it is outdated, while the
    // verdict itself stays so the next pass still runs as a re-review. It is
    // recorded before the push is evaluated: the dispatcher can apply the
    // re-review transition as soon as it commits, and the pass it starts names
    // the head it covers, which must be the pushed one.
    const stampHead = async () => {
      const headSha = string(object(pullRequest?.head)?.sha)?.toLowerCase();
      if (event !== 'pullRequestUpdated' || !headSha || !pullRequestNumber) return;
      const headAt = timestamp(pullRequest?.updated_at);
      // A pull request attached to its issue's card records its head there, while it is the one out.
      if (relatedItem && attachedPullRequestSource(relatedItem, repositoryId, repositoryName, pullRequestNumber)) {
        await recordPullRequestHead(this.options.storage, {
          orgId: relatedItem.orgId,
          id: relatedItem.id,
          headSha,
          headAt,
          ownedPullRequestNumber: pullRequestNumber,
        });
        return;
      }
      if (relatedItem?.externalSource?.type !== 'pull-request') return;
      const parent = await this.#linkedClosureItem(
        project.orgId,
        project.factoryProjectId,
        repositoryId,
        repositoryName,
        pullRequestNumber,
        relatedItem,
      );
      // The authoring Work item mirrors the verdict of the pull request it has
      // out; a push to an older one must not mark its successor's verdict.
      await recordPullRequestHead(this.options.storage, {
        orgId: relatedItem.orgId,
        id: relatedItem.id,
        headSha,
        headAt,
      });
      if (parent) {
        await recordPullRequestHead(this.options.storage, {
          orgId: parent.orgId,
          id: parent.id,
          headSha,
          headAt,
          ownedPullRequestNumber: pullRequestNumber,
        });
      }
    };
    await stampHead();
    const evaluated =
      event === 'pullRequestUpdated' && relatedItem
        ? ((await this.options.storage.get({ orgId: relatedItem.orgId, id: relatedItem.id })) ?? relatedItem)
        : relatedItem;
    const deliveryIdentity = `${installationId}:${parsed.deliveryId}`;
    // A pull request opening concerns two cards: its own Review card, which the
    // arrival rule files — committed against the Work item that authored the
    // pull request when one exists, because that binding is what links the two
    // — and that authoring item, which is now out for review. The arrival is
    // the delivery's own evaluation; the item's is a second one, under an
    // identity suffixed with its id, because ingress identities are the replay
    // key and reusing the delivery's own would drop it as a duplicate.
    const pullRequestOpened = event === 'pullRequestOpened';
    const primary = await evaluate(evaluated, deliveryIdentity, pullRequestOpened);
    // A closed pull request is the one *other* event both linked cards need:
    // the Review card has to close, and the Work item that wrote the code has
    // to finish (on merge) or at least stop recording it as open. Resolution binds the delivery to
    // whichever card it matched first, so evaluate the other one too.
    const linked =
      (event === 'pullRequestMerged' || event === 'pullRequestClosed') && relatedItem && pullRequestNumber
        ? await this.#linkedClosureItem(
            project.orgId,
            project.factoryProjectId,
            repositoryId,
            repositoryName,
            pullRequestNumber,
            relatedItem,
            // Only a trusted author's (or Factory's) pull request may finish a card by its branch name.
            // The lookup is needed only when an unlinked Review card leaves the branch to decide.
            relatedItem.externalSource?.type === 'pull-request' &&
              !relatedItem.parentWorkItemId &&
              (pullRequestFactoryAuthored ||
                (pullRequestAuthor !== undefined &&
                  (await trustedCollaborator(this.options.github, {
                    installationId,
                    repository: repositoryName,
                    login: pullRequestAuthor,
                  }))))
              ? sameRepositoryHeadBranch(pullRequest, repositoryId)
              : undefined,
          )
        : undefined;
    // Moving the card to Done does not touch its pull request fields, so without
    // this the card reads "open" until the next sweep and still offers Re-review.
    // Stamped after the evaluations, which commit at the revision they read.
    const stampClosed = async (companionStatus?: string) => {
      if (!pullRequestNumber) return;
      // The authoring Work item records which pull request it has out, so an
      // agent cannot close the work while that pull request is still open.
      if (pullRequestOpened) {
        // Mirrors the out-for-review rule's trust gate. A replayed opened
        // delivery only restores the mark (after a failed write) while the
        // pull request's Review card still records it open, so a redelivery
        // after the close cannot block the Work item again.
        const trusted = (actor.type === 'github' && actor.trusted) || pullRequestFactoryAuthored;
        if (!authoringItem || !trusted || authoringItem.metadata?.openPullRequestNumber === pullRequestNumber) return;
        const reviewCard = await this.#linkedClosureItem(
          project.orgId,
          project.factoryProjectId,
          repositoryId,
          repositoryName,
          pullRequestNumber,
          authoringItem,
        );
        // Filed on the authoring card itself, the pull request's own source says whether it is open.
        const attached = attachedPullRequestSource(authoringItem, repositoryId, repositoryName, pullRequestNumber);
        const recordedState = reviewCard ? reviewCard.workItem.state : attached?.state;
        const stillOpen =
          companionStatus === 'replayed'
            ? (reviewCard !== undefined || attached !== undefined) &&
              !['closed', 'merged'].includes(recordedState ?? '')
            : !['closed', 'merged'].includes(recordedState ?? '');
        if (!stillOpen) return;
        // Only a pull request the card wrote is the one it has out. One filed there because it
        // closes the issue is someone else's work: recording it would stop the builder's own
        // self-review and pull request.
        const headBranch = string(object(pullRequest?.head)?.ref);
        const ownedByCard =
          home?.reason === 'authored' ||
          (home === undefined &&
            (attached === undefined || pullRequestFactoryAuthored || cardOwnsBranch(authoringItem, headBranch)));
        if (!ownedByCard) return;
        // The head comes along so a head recorded for an earlier pull
        // request cannot mark this one's verdict outdated.
        await this.options.storage.update({
          orgId: authoringItem.orgId,
          id: authoringItem.id,
          userId: 'factory-rule-dispatcher',
          patch: {
            metadata: {
              openPullRequestNumber: pullRequestNumber,
              pullRequestHeadSha: string(object(pullRequest?.head)?.sha)?.toLowerCase() ?? null,
              pullRequestHeadAt: timestamp(pullRequest?.updated_at) ?? null,
            },
          },
        });
        return;
      }
      if (event !== 'pullRequestMerged' && event !== 'pullRequestClosed') return;
      for (const card of [relatedItem, linked]) {
        if (!card) continue;
        if (card.externalSource?.type !== 'pull-request') {
          // A pull request attached to this card settles on its own source, never the issue's.
          const attached = attachedPullRequestSource(card, repositoryId, repositoryName, pullRequestNumber);
          if (attached) {
            await this.options.storage.syncWorkItemSource({
              orgId: card.orgId,
              factoryProjectId: card.factoryProjectId,
              provider: attached.provider,
              externalId: attached.externalId,
              patch: {
                state: event === 'pullRequestMerged' ? 'merged' : 'closed',
                metadata: { state: 'closed', merged: event === 'pullRequestMerged' },
              },
            });
          }
          // Numbers repeat across repositories: a card carrying pull requests settles only for one of its own.
          if (!attached && pullRequestSources(card).length > 0) continue;
          // A merge settles the review, so the authoring Work item's mirrored
          // "request changes" no longer stops it from being closed.
          // Only the pull request the card has out settles it; an older one
          // merging must not clear a verdict that belongs to its successor.
          const recorded = card.metadata?.openPullRequestNumber;
          const ownsCard = typeof recorded !== 'number' || recorded === pullRequestNumber;
          const settledReviews = settledOutcomeRecords(card.metadata, pullRequestNumber);
          const settled = {
            ...(ownsCard && event === 'pullRequestMerged' && typeof card.metadata?.reviewVerdict === 'string'
              ? { reviewVerdict: null }
              : {}),
            ...(ownsCard && event === 'pullRequestMerged' && settledReviews
              ? { [OUTCOME_RECORDS_METADATA_KEY]: settledReviews }
              : {}),
            // With several pull requests on the card, the newest one its sessions opened is out next;
            // someone else's pull request never becomes the card's own.
            ...(recorded === pullRequestNumber
              ? { openPullRequestNumber: newestOwnedOpenPullRequestNumber(card, pullRequestNumber) }
              : {}),
          };
          if (Object.keys(settled).length > 0) {
            await this.options.storage.update({
              orgId: card.orgId,
              id: card.id,
              userId: 'factory-rule-dispatcher',
              patch: { metadata: settled },
            });
          }
          continue;
        }
        await this.options.storage.syncCard({
          orgId: card.orgId,
          id: card.id,
          userId: 'factory-rule-dispatcher',
          patch: { metadata: { state: 'closed', merged: event === 'pullRequestMerged' } },
        });
      }
    };
    const authoringItem =
      linked === undefined &&
      pullRequestOpened &&
      relatedItem !== undefined &&
      relatedItem.externalSource?.type !== 'pull-request'
        ? relatedItem
        : undefined;
    if (linked === undefined && authoringItem === undefined) {
      await stampClosed();
      return primary;
    }
    const companion = linked ?? authoringItem;
    const secondary = await evaluate(companion, `${deliveryIdentity}:${companion?.id ?? 'pull-request'}`);
    await stampClosed(secondary.status);
    for (const status of ['committed', 'replayed'] as const) {
      if (primary.status === status || secondary.status === status) return { status };
    }
    return primary;
  }

  /**
   * The other card a closed pull request concerns, joined through the Review
   * card's `parentWorkItemId` — the link `upsertLinkedWorkItem` records when the
   * pull request is opened, and therefore an exact join that needs no branch
   * heuristics. Returns nothing when the pull request has only one card, which
   * is every pull request Factory did not open from a work item's session.
   */
  async #linkedClosureItem(
    orgId: string,
    projectId: string,
    repositoryId: number,
    repositoryFullName: string,
    pullRequestNumber: number,
    resolved: Card,
    headBranch?: string,
  ): Promise<Card | undefined> {
    await this.options.storage.copyLegacyCards({
      orgId,
      factoryProjectId: projectId,
      sources: githubItemSources(repositoryId, 'pull-request', pullRequestNumber),
    });
    const items = await this.options.storage.listShared({ orgId, factoryProjectId: projectId });
    const linked =
      resolved.externalSource?.type === 'pull-request'
        ? // Bound to the pull request's own Review card: follow the recorded
          // link back to the work item that authored it. A card filed without
          // that link (no provenance when the pull request opened) is joined by
          // its head branch, so the merge still finishes the authoring item.
          resolved.parentWorkItemId
          ? await this.#parentItem(orgId, projectId, items, resolved)
          : branchAuthoringItem(items, headBranch, repositoryId, repositoryFullName)
        : // Bound to the work item (provenance): find the Review card this pull
          // request opened, and only when it names this item as its parent — a
          // card for the same number in another repository is not this one's.
          items.find(
            item =>
              item.parentWorkItemId === resolved.id &&
              (item.externalSource?.externalId === canonicalSourceKey('pull-request', pullRequestNumber) ||
                item.externalSource?.externalId === legacySourceKey(repositoryId, 'pull-request', pullRequestNumber)) &&
              cardBelongsToRepository(item, repositoryId, repositoryFullName),
          );
    return linked && linked.id !== resolved.id ? structuredClone(linked) : undefined;
  }

  /**
   * The existing card a pull request opened for the first time belongs with, or undefined when it
   * gets a card of its own. The card must be open and own an issue: a pull request's own card never
   * takes another, and a card from an integration whose merge requests are its own (GitLab) keeps to
   * those. A GitHub card must also belong to this repository; a card from another integration (Jira,
   * Linear, incident.io) carries no repository of its own to match against, so it is taken as it is.
   * In order: the card that authored it (on a board that reviews pull requests), by provenance or session branch,
   * when the pull request is Factory-authored or its author is trusted; it is filed there. Factory's
   * own pull request is its card's whatever the card was filed from — nothing (created by hand or
   * from a Slack thread) or a source that is no issue (a Dependabot alert) — unless the card is
   * another repository's. Then,
   * whoever opened it, the card of the first issue its description says it closes; it links to that
   * one. Linking runs nothing: an outsider's pull request is recorded as untrusted there.
   */
  async #pullRequestHome(input: {
    orgId: string;
    factoryProjectId: string;
    repositoryId: number;
    repositoryName: string;
    pullRequestNumber: number;
    matchedItem: Card | undefined;
    factoryAuthored: boolean;
    authorTrusted: boolean;
    body: string | undefined;
  }): Promise<{ card: Card; reason: FactoryPullRequestHome['reason']; alsoCloses: string[] } | undefined> {
    const items = await this.options.storage.listShared({
      orgId: input.orgId,
      factoryProjectId: input.factoryProjectId,
    });
    const filed = items.some(
      item =>
        attachedPullRequestSource(item, input.repositoryId, input.repositoryName, input.pullRequestNumber) ||
        (item.externalSource?.type === 'pull-request' &&
          (item.externalSource.externalId === canonicalSourceKey('pull-request', input.pullRequestNumber) ||
            item.externalSource.externalId ===
              legacySourceKey(input.repositoryId, 'pull-request', input.pullRequestNumber)) &&
          cardBelongsToRepository(item, input.repositoryId, input.repositoryName)),
    );
    if (filed) return undefined;
    const open = (card: Card) =>
      card.externalSource?.type !== 'pull-request' &&
      card.externalSource?.integrationId !== 'gitlab' &&
      !isTerminalWorkItem(this.#boards(input), card);
    const eligible = (card: Card) =>
      card.externalSource != null &&
      open(card) &&
      (card.externalSource.integrationId !== 'github' ||
        cardBelongsToRepository(card, input.repositoryId, input.repositoryName));
    // Factory wrote the pull request from the card, so the card needs no issue in this repository
    // to vouch for it; a card that names another repository still keeps to that one.
    const wroteIt = (card: Card) =>
      input.factoryAuthored
        ? open(card) &&
          (card.externalSource?.integrationId !== 'github' ||
            !cardInOtherRepository(card, input.repositoryId, input.repositoryName))
        : eligible(card);
    const closed = closingIssueNumbers(input.body, { provider: 'github', repository: input.repositoryName }).flatMap(
      issueNumber => {
        const card = items.find(
          item =>
            (item.externalSource?.externalId === canonicalSourceKey('issue', issueNumber) ||
              item.externalSource?.externalId === legacySourceKey(input.repositoryId, 'issue', issueNumber)) &&
            eligible(item),
        );
        return card ? [card] : [];
      },
    );
    const alsoCloses = (home: Card) => [...new Set(closed.map(card => card.id))].filter(id => id !== home.id);
    // Resolution can match a card by branch alone, so only a trusted (or Factory's) pull request
    // is taken as that card's own.
    if (
      (input.factoryAuthored || input.authorTrusted) &&
      input.matchedItem &&
      wroteIt(input.matchedItem) &&
      pullRequestReviewPhase(this.#boards(input).get(boardForWorkItem(input.matchedItem))) !== undefined
    ) {
      return { card: input.matchedItem, reason: 'authored', alsoCloses: alsoCloses(input.matchedItem) };
    }
    // It is held by the first issue it closes; the others link to it.
    const first = closed[0];
    return first ? { card: structuredClone(first), reason: 'closes', alsoCloses: alsoCloses(first) } : undefined;
  }

  async #relatedItem(
    orgId: string,
    projectId: string,
    repositoryId: number,
    repositoryFullName: string,
    issueNumber: number | undefined,
    pullRequestNumber: number | undefined,
    pullRequestHeadBranch: string | undefined,
    provenance: FactoryPullRequestProvenanceData | null,
    preferAuthoringItem = false,
  ): Promise<Card | undefined> {
    // A finished card may still be only in the legacy table; copy it so the event finds it.
    await this.options.storage.copyLegacyCards({
      orgId,
      factoryProjectId: projectId,
      sources: [
        ...(issueNumber ? githubItemSources(repositoryId, 'issue', issueNumber) : []),
        ...(pullRequestNumber ? githubItemSources(repositoryId, 'pull-request', pullRequestNumber) : []),
      ],
    });
    if (provenance) await this.options.storage.getForProject(orgId, projectId, provenance.workItemId);
    const items =
      issueNumber && !provenance
        ? (
            await Promise.all(
              githubItemSources(repositoryId, 'issue', issueNumber).map(source =>
                this.options.storage.getByProjectSource({ orgId, factoryProjectId: projectId, source }),
              ),
            )
          ).filter((card): card is Card => card !== null)
        : await this.options.storage.listShared({ orgId, factoryProjectId: projectId });
    const resolved = this.#resolveItem(
      items,
      repositoryId,
      repositoryFullName,
      issueNumber,
      pullRequestNumber,
      pullRequestHeadBranch,
      provenance,
    );
    // Feedback on a pull request has to reach the item that *wrote* the code.
    // Provenance normally lands it there directly, but when provenance is
    // missing the PR-number lookup wins and returns the PR's own Review card
    // instead — a board the feedback rules deliberately refuse to act on, so
    // the wake is silently dropped. The linked card records its author in
    // `parentWorkItemId`, so follow that link back rather than relaxing the
    // guard, which would let a Review card react to its own posted review.
    if (preferAuthoringItem && resolved?.externalSource?.type === 'pull-request' && resolved.parentWorkItemId) {
      return structuredClone((await this.#parentItem(orgId, projectId, items, resolved)) ?? resolved);
    }
    return resolved && structuredClone(resolved);
  }

  /** The card `child` was filed from; read on its own when the board list lacks it (not copied yet). */
  async #parentItem(orgId: string, projectId: string, items: readonly Card[], child: Card): Promise<Card | undefined> {
    if (!child.parentWorkItemId) return undefined;
    return (
      items.find(item => item.id === child.parentWorkItemId) ??
      (await this.options.storage.getForProject(orgId, projectId, child.parentWorkItemId)) ??
      undefined
    );
  }

  #resolveItem(
    items: readonly Card[],
    repositoryId: number,
    repositoryFullName: string,
    issueNumber: number | undefined,
    pullRequestNumber: number | undefined,
    pullRequestHeadBranch: string | undefined,
    provenance: FactoryPullRequestProvenanceData | null,
  ): Card | undefined {
    if (provenance) return items.find(item => item.id === provenance.workItemId);
    if (issueNumber) {
      return (
        items.find(
          item =>
            item.externalSource?.externalId === canonicalSourceKey('issue', issueNumber) &&
            cardBelongsToRepository(item, repositoryId, repositoryFullName),
        ) ?? items.find(item => item.externalSource?.externalId === legacySourceKey(repositoryId, 'issue', issueNumber))
      );
    }
    if (pullRequestNumber) {
      return (
        items.find(
          item =>
            item.externalSource?.externalId === canonicalSourceKey('pull-request', pullRequestNumber) &&
            cardBelongsToRepository(item, repositoryId, repositoryFullName),
        ) ??
        items.find(
          item => item.externalSource?.externalId === legacySourceKey(repositoryId, 'pull-request', pullRequestNumber),
        ) ??
        // A pull request attached to its issue's card.
        items.find(item => attachedPullRequestSource(item, repositoryId, repositoryFullName, pullRequestNumber)) ??
        // Provenance fallback: a PR pushed from a work item's session branch
        // belongs to that item even when no gh-pr-create provenance was
        // recorded (session predating state seeding, or the PR was opened
        // outside the tracked tool call). Session branches are per-item
        // (`factory/issue-N`), so a head-branch match is unambiguous.
        branchAuthoringItem(items, pullRequestHeadBranch, repositoryId, repositoryFullName)
      );
    }
    return undefined;
  }
}

export interface ReconcilePullRequestState {
  updatedAt?: string;
  headSha?: string;
  title: string;
  url: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  assignees?: string[];
  requestedReviewers?: string[];
  labels?: string[];
  headBranch: string;
  baseBranch: string;
  author?: string;
  createdAt?: string;
  mergedBy?: string;
}

export interface PolledPullRequestState extends ReconcilePullRequestState {
  createdAt: string;
  /** Carried so a replayed opening records the head it opens with, as the webhook does. */
  headSha?: string;
  updatedAt?: string;
}

export type GithubPullRequestFetcher = (input: {
  installationId: number;
  repository: string;
  number: number;
}) => Promise<ReconcilePullRequestState | undefined>;

export function issueMetadata(
  item: Card,
  repositoryId: number,
  issueNumber: number,
  state: Pick<ReconcileIssueState, 'author' | 'labels' | 'assignees'>,
  authorTrusted: boolean | undefined,
) {
  // Metadata sync for open issues
  const desiredMetadata = {
    githubRepositoryId: repositoryId,
    githubIssueNumber: issueNumber,
    state: 'open' as const,
    ...(state.author === undefined ? {} : { author: state.author }),
    ...(state.assignees === undefined ? {} : { assignees: state.assignees }),
    ...(state.labels === undefined ? {} : { labels: state.labels }),
  };
  const current = { ...item.workItem.metadata, ...item.metadata };
  const trustStale = authorTrusted !== undefined && current.authorTrusted !== authorTrusted;
  const metadataChanged =
    trustStale ||
    current.githubRepositoryId !== desiredMetadata.githubRepositoryId ||
    current.githubIssueNumber !== desiredMetadata.githubIssueNumber ||
    current.state !== desiredMetadata.state ||
    (state.author !== undefined && current.author !== state.author) ||
    (state.assignees !== undefined && !sameStrings(current.assignees, state.assignees)) ||
    (state.labels !== undefined && !sameStrings(current.labels, state.labels));

  return metadataChanged ? { ...desiredMetadata, ...(trustStale ? { authorTrusted } : {}) } : undefined;
}

export interface ReconcileIssueState {
  title: string;
  url: string;
  state: 'open' | 'closed';
  /** GitHub close reason: `completed`, `not_planned`, or `duplicate`. */
  stateReason?: string;
  assignees?: string[];
  labels?: string[];
  author?: string;
  createdAt?: string;
  updatedAt?: string;
}

export type GithubIssueFetcher = (input: {
  installationId: number;
  repository: string;
  number: number;
}) => Promise<ReconcileIssueState | undefined | null>;

/** Lists a repository's open issues (pull requests excluded) for missed-open discovery. */
export type GithubOpenIssueLister = (input: {
  installationId: number;
  repository: string;
}) => Promise<Array<ReconcileIssueState & { number: number }>>;

/**
 * Lists a repository's open, non-draft pull requests opened at or after
 * `createdSince` (epoch ms) for missed-open discovery.
 */
export type GithubOpenPullRequestLister = (input: {
  installationId: number;
  /** An org the repository is linked in, so the installation is reached through that org's GitHub mode. */
  orgId?: string;
  repository: string;
  createdSince: number;
}) => Promise<Array<PolledPullRequestState & { number: number }>>;

/** The facts of an open, non-draft pull request as a version-control listing reports them. */
export function listedPullRequestState(pullRequest: PullRequest): PolledPullRequestState & { number: number } {
  return {
    number: Number(pullRequest.id),
    title: pullRequest.title,
    url: pullRequest.url,
    state: 'open',
    draft: false,
    merged: false,
    assignees: pullRequest.assignees ?? [],
    requestedReviewers: pullRequest.requestedReviewers ?? [],
    labels: pullRequest.labels ?? [],
    headBranch: pullRequest.headBranch,
    baseBranch: pullRequest.baseBranch,
    ...(pullRequest.author ? { author: pullRequest.author } : {}),
    createdAt: pullRequest.createdAt,
    headSha: pullRequest.headSha,
    updatedAt: pullRequest.updatedAt,
  };
}

/**
 * Missed-open discovery reads at most this many pages per repository per sweep,
 * so a repository flooded with pull requests (or a listing whose cursor never
 * ends) cannot grow a sweep's API cost without limit. A missed open is among
 * the newest, and thirty per page keeps the 600 newest in reach.
 */
const OPEN_PULL_REQUEST_DISCOVERY_MAX_PAGES = 20;

/**
 * Missed-open discovery over an integration's version-control capability.
 * GitHub lists open pull requests newest first, so paging stops at the first
 * page opened entirely before `createdSince`, or at the page cap.
 */
export function openPullRequestLister(
  versionControl: Pick<VersionControl, 'listPullRequests'>,
): GithubOpenPullRequestLister {
  return async ({ installationId, orgId, repository, createdSince }) => {
    const states: Array<PolledPullRequestState & { number: number }> = [];
    let cursor: string | null = '1';
    for (let page = 0; cursor !== null && page < OPEN_PULL_REQUEST_DISCOVERY_MAX_PAGES; page += 1) {
      // Drafts are listed too: a page of drafts still tells how far back the listing has reached.
      const listed: PullRequestPage = await versionControl.listPullRequests({
        connection: { type: 'app-installation', installationId, ...(orgId ? { orgId } : {}) },
        sourceId: repository,
        state: 'open',
        includeDrafts: true,
        cursor,
      });
      // A pull request without a parseable creation time counts as recent rather than ending the scan.
      const recent = listed.pullRequests.filter(pullRequest => !(Date.parse(pullRequest.createdAt) < createdSince));
      states.push(...recent.filter(pullRequest => !pullRequest.draft).map(listedPullRequestState));
      if (recent.length === 0) break;
      cursor = listed.nextCursor;
    }
    return states;
  };
}

export interface ReconcileRepository {
  id: number;
  fullName: string;
  installationId: number;
  /** The projects linked to it, when the caller already read them. */
  projects?: readonly ExternalRepositoryProjectTarget[];
}

export interface ReconcileSweepSummary {
  /** Factory-configured repositories included in the sweep. */
  repositories: number;
  /** PRs whose live state was fetched from GitHub. */
  checked: number;
  /** Missed merges replayed through the rules ingress. */
  merged: number;
  /** Missed closes-without-merge replayed through the rules ingress. */
  closed: number;
  /** PRs/issues (or whole repositories) skipped because of an error. */
  failed: number;
  /** Error samples with context, capped at {@link RECONCILE_ERROR_SAMPLE_LIMIT}. */
  errors: Array<{ repository: string; pullRequestNumber?: number; issueNumber?: number; error: string }>;
}

export type GithubPullRequestReconciler = (repositories: ReconcileRepository[]) => Promise<ReconcileSweepSummary>;

export interface GithubPullRequestDiscoverySummary {
  /** Factory-configured repositories included in the sweep. */
  repositories: number;
  /** Open pull requests listed, opened since their repository was linked. */
  listed: number;
  /** Open pull requests with no card, replayed as missed opens. */
  created: number;
  /** Open pull requests whose authoring card had lost its open mark, restored by replaying the opening. */
  repaired: number;
  /** Repositories or pull requests skipped because of an error. */
  failed: number;
  /** Error samples with context, capped at {@link RECONCILE_ERROR_SAMPLE_LIMIT}. */
  errors: Array<{ repository: string; pullRequestNumber?: number; error: string }>;
}

export type GithubPullRequestDiscovery = (
  repositories: ReconcileRepository[],
) => Promise<GithubPullRequestDiscoverySummary>;

export const RECONCILE_ERROR_SAMPLE_LIMIT = 5;

export function sameStrings(left: unknown, right: string[] | undefined): boolean {
  if (right === undefined) return true;
  if (!Array.isArray(left)) return false;
  const leftValues = new Set(left.flatMap(value => (typeof value === 'string' ? [value] : [])));
  const rightValues = new Set(right);
  return leftValues.size === rightValues.size && [...leftValues].every(value => rightValues.has(value));
}

/**
 * Extracts the PR number a work item tracks, but only when the item belongs
 * to the given repository. Card URLs pin the repository unambiguously; the
 * legacy source key embeds the repository id. Canonical keys (`github-pr:N`)
 * carry no repository, so they are only trusted when the item has no URL —
 * a project mapped to multiple repositories must not reconcile one repo's
 * card against another repo's PR number.
 */
export function reconcilablePullRequestNumber(item: Card, repository: ReconcileRepository): number | undefined {
  if (item.externalSource?.type !== 'pull-request') return undefined;
  const url = item.externalSource.url;
  if (url) {
    const match = /^https?:\/\/[^/]+\/(.+)\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
    if (!match) return undefined;
    return match[1] === repository.fullName ? Number(match[2]) : undefined;
  }
  const externalId = item.externalSource.externalId;
  const legacy = /^github:(\d+):pull-request:(\d+)$/.exec(externalId);
  if (legacy) return Number(legacy[1]) === repository.id ? Number(legacy[2]) : undefined;
  const canonical = /^github-pr:(\d+)$/.exec(externalId);
  return canonical ? Number(canonical[1]) : undefined;
}

/** The number of an attached pull request source, when it belongs to the given repository. */
function attachedPullRequestNumber(source: WorkItemSourceRow, repository: ReconcileRepository): number | undefined {
  if (source.integrationId !== 'github') return undefined;
  if (source.url) {
    const match = /^https?:\/\/[^/]+\/(.+)\/pull\/(\d+)(?:[/?#]|$)/.exec(source.url);
    return match && match[1] === repository.fullName ? Number(match[2]) : undefined;
  }
  const legacy = /^pull-request:github:(\d+):pull-request:(\d+)$/.exec(source.externalId);
  return legacy && Number(legacy[1]) === repository.id ? Number(legacy[2]) : undefined;
}

/**
 * Extracts the issue number a work item tracks, but only when the item
 * belongs to the given repository. Stricter than
 * {@link reconcilablePullRequestNumber}: a canonical key with no URL is only
 * trusted when the intake-stamped `githubRepositoryId` confirms the
 * repository, because the sweep initiates closes on its own.
 */
export function reconcilableIssueNumber(item: Card, repository: ReconcileRepository): number | undefined {
  if (item.externalSource?.type !== 'issue') return undefined;
  const url = item.externalSource.url;
  if (url) {
    const match = /^https?:\/\/[^/]+\/(.+)\/issues\/(\d+)(?:[/?#]|$)/.exec(url);
    if (!match) return undefined;
    // A renamed repository leaves the old owner/name in the card URL, so a
    // URL mismatch still defers to the stable intake-stamped repository id.
    const belongs = match[1] === repository.fullName || item.workItem.metadata?.githubRepositoryId === repository.id;
    return belongs ? Number(match[2]) : undefined;
  }
  const externalId = item.externalSource.externalId;
  const legacy = /^github:(\d+):issue:(\d+)$/.exec(externalId);
  if (legacy) return Number(legacy[1]) === repository.id ? Number(legacy[2]) : undefined;
  const canonical = /^github-issue:(\d+)$/.exec(externalId);
  if (!canonical) return undefined;
  // Canonical keys carry no repository; only the intake-stamped repository id
  // can attribute a URL-less card, and guessing would let a multi-repo
  // project close repo B's card because repo A's same-numbered issue closed.
  return item.workItem.metadata?.githubRepositoryId === repository.id ? Number(canonical[1]) : undefined;
}

export function reconciledIssueClosedEvent(
  repository: ReconcileRepository,
  issueNumber: number,
  state: ReconcileIssueState,
): ParsedGithubWebhook {
  return {
    event: 'issues',
    // Stable per (repository, issue): the ingress dedupe makes repeat
    // reconcile cycles replay instead of re-committing decisions.
    deliveryId: `reconcile:${repository.id}:issue:${issueNumber}:closed`,
    payload: {
      action: 'closed',
      installation: { id: repository.installationId },
      repository: { id: repository.id, full_name: repository.fullName },
      sender: { login: state.author ?? 'github' },
      issue: {
        number: issueNumber,
        title: state.title,
        html_url: state.url,
        state: 'closed',
        ...(state.stateReason ? { state_reason: state.stateReason } : {}),
        ...(state.createdAt ? { created_at: state.createdAt } : {}),
        ...(state.updatedAt ? { updated_at: state.updatedAt } : {}),
        assignees: githubUsers(state.assignees),
      },
    },
  };
}

/**
 * The label-drift replay: an open issue whose labels changed without a
 * `labeled`/`unlabeled` webhook ever arriving (Factory was down, the delivery
 * was lost, or the label was applied by something other than a delivery the
 * webhook saw). Synthesized as an `opened` delivery so the deployment's
 * `issueOpened` rule decides placement, exactly as it does at arrival — one
 * source of placement policy for both.
 */
export function reconciledIssueRelabeledEvent(
  repository: ReconcileRepository,
  issueNumber: number,
  state: ReconcileIssueState,
): ParsedGithubWebhook {
  const labels = state.labels ?? [];
  // GitHub updates `updated_at` for a label change. Including it makes retries
  // of one observed issue version idempotent while allowing A → B → A to replay
  // its final A placement as a new version. Synthetic callers without it retain
  // the legacy label-only identity.
  const digest = createHash('sha256')
    .update([...labels].sort().join('\n'))
    .digest('hex')
    .slice(0, 16);
  const version = state.updatedAt ? `:${createHash('sha256').update(state.updatedAt).digest('hex').slice(0, 16)}` : '';
  return {
    event: 'issues',
    deliveryId: `reconcile:${repository.id}:issue:${issueNumber}:relabeled:${digest}${version}`,
    payload: {
      // `opened` is the event that carries an issue's labels through the rules;
      // an already-filed card is re-placed by the decision, not re-materialized.
      action: 'opened',
      installation: { id: repository.installationId },
      repository: { id: repository.id, full_name: repository.fullName },
      sender: { login: state.author ?? 'github' },
      issue: {
        number: issueNumber,
        title: state.title,
        html_url: state.url,
        state: 'open',
        ...(state.createdAt ? { created_at: state.createdAt } : {}),
        ...(state.updatedAt ? { updated_at: state.updatedAt } : {}),
        assignees: githubUsers(state.assignees),
        labels: githubLabels(labels),
      },
    },
  };
}

/**
 * The missed-open replay: an open issue with no Work card, because its
 * `opened` delivery never reached the rules ingress. Synthesized as the same
 * `opened` delivery so the deployment's `issueOpened` rule decides whether and
 * where it lands, exactly as it would have at arrival. The delivery id is
 * stable per issue so repeat sweeps dedupe at the ingress.
 */
export function reconciledIssueOpenedEvent(
  repository: ReconcileRepository,
  issueNumber: number,
  state: ReconcileIssueState,
): ParsedGithubWebhook {
  const event = reconciledIssueRelabeledEvent(repository, issueNumber, state);
  return { ...event, deliveryId: `reconcile:${repository.id}:issue:${issueNumber}:opened` };
}

export function polledPullRequestEvent(
  repository: ReconcileRepository,
  pullRequestNumber: number,
  state: PolledPullRequestState,
): ParsedGithubWebhook {
  return {
    event: 'pull_request',
    deliveryId: `poll:${repository.id}:pull-request:${pullRequestNumber}:${state.createdAt}`,
    payload: {
      action: 'opened',
      installation: { id: repository.installationId },
      repository: { id: repository.id, full_name: repository.fullName },
      sender: { login: state.author ?? '__unknown__' },
      pull_request: pullRequestPayload(pullRequestNumber, state),
    },
  };
}

/**
 * Replays an open pull request that has no card as the `opened` delivery
 * GitHub never sent. The delivery id is stable per pull request so repeat
 * sweeps dedupe at the ingress.
 */
export function reconciledPullRequestOpenedEvent(
  repository: ReconcileRepository,
  pullRequestNumber: number,
  state: PolledPullRequestState,
): ParsedGithubWebhook {
  return {
    ...polledPullRequestEvent(repository, pullRequestNumber, state),
    deliveryId: `reconcile:${repository.id}:pull-request:${pullRequestNumber}:opened`,
  };
}

export function reconciledClosedEvent(
  repository: ReconcileRepository,
  pullRequestNumber: number,
  state: ReconcilePullRequestState,
): ParsedGithubWebhook {
  return reconciledPullRequestEvent(repository, pullRequestNumber, { ...state, state: 'closed' });
}

function reconciledPullRequestEvent(
  repository: ReconcileRepository,
  pullRequestNumber: number,
  state: ReconcilePullRequestState,
): ParsedGithubWebhook {
  const outcome = state.state === 'open' ? 'open' : state.merged ? 'merged' : 'closed';
  return {
    event: 'pull_request',
    // Stable per (repository, PR, outcome): the ingress dedupe makes repeat
    // reconcile cycles replay instead of re-committing decisions.
    deliveryId: `reconcile:${repository.id}:pull-request:${pullRequestNumber}:${outcome}`,
    payload: {
      action: state.state === 'open' ? 'opened' : 'closed',
      installation: { id: repository.installationId },
      repository: { id: repository.id, full_name: repository.fullName },
      sender: { login: state.mergedBy ?? 'github' },
      pull_request: pullRequestPayload(pullRequestNumber, state),
    },
  };
}

function pullRequestPayload(
  pullRequestNumber: number,
  state: ReconcilePullRequestState & Pick<Partial<PolledPullRequestState>, 'headSha' | 'updatedAt'>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    number: pullRequestNumber,
    title: state.title,
    html_url: state.url,
    state: state.state,
    draft: state.draft,
    merged: state.merged,
    assignees: githubUsers(state.assignees),
    requested_reviewers: githubUsers(state.requestedReviewers),
    labels: githubLabels(state.labels),
    head: { ref: state.headBranch, ...(state.headSha ? { sha: state.headSha } : {}) },
    base: { ref: state.baseBranch },
  };
  if (state.createdAt) payload.created_at = state.createdAt;
  if (state.updatedAt) payload.updated_at = state.updatedAt;
  if (state.author) payload.user = { login: state.author };
  return payload;
}

function githubUsers(logins: readonly string[] = []): Array<{ login: string }> {
  return logins.map(login => ({ login }));
}

function githubLabels(names: readonly string[] = []): Array<{ name: string }> {
  return names.map(name => ({ name }));
}

function reconciledPullRequestMetadata(
  state: ReconcilePullRequestState,
  reconciliation: 'clear' | 'settled' | undefined,
  authorTrusted?: boolean,
): Record<string, unknown> {
  return {
    state: state.state,
    draft: state.draft,
    merged: state.merged,
    ...(state.author ? { author: state.author } : {}),
    ...(state.assignees ? { assignees: state.assignees } : {}),
    ...(state.requestedReviewers ? { requestedReviewers: state.requestedReviewers } : {}),
    ...(state.labels ? { labels: state.labels } : {}),
    ...(authorTrusted === undefined ? {} : { authorTrusted }),
    ...(reconciliation === undefined
      ? {}
      : {
          [FACTORY_PULL_REQUEST_RECONCILIATION_KEY]:
            reconciliation === 'settled' ? (state.merged ? 'merged' : 'closed') : null,
        }),
  };
}

function reconciledPullRequestOutcome(metadata: Record<string, unknown>): 'merged' | 'closed' | undefined {
  if (metadata.state !== 'closed' || typeof metadata.merged !== 'boolean') return undefined;
  return metadata.merged ? 'merged' : 'closed';
}

/**
 * The webhook handler retires subscriptions itself; the sweep replays only the
 * rules ingress, so without this the thread's PR chip and the workspace row
 * stay `open` forever on a deployment GitHub cannot reach.
 */
async function retireReconciledSubscriptions(
  storage: IntegrationStorageHandle,
  repository: ReconcileRepository,
  pullRequestNumber: number,
  merged: boolean,
  orgId?: string,
): Promise<void> {
  const target = changeRequestTargetKey({
    installationExternalId: String(repository.installationId),
    repositoryExternalId: String(repository.id),
    changeRequestId: String(pullRequestNumber),
  });
  const rows = await storage.subscriptions.listByTarget(target);
  await Promise.all(
    rows
      .filter(row => row.status === 'open' && (!orgId || row.orgId === orgId))
      .map(row => storage.subscriptions.updateStatus(row.id, merged ? 'merged' : 'closed')),
  );
}

export async function repairPullRequest(
  options: GithubRulesOptions,
  repository: ReconcileRepository,
  pullRequestNumber: number,
  state: ReconcilePullRequestState,
  cards: Card[],
  authorTrust: ReturnType<typeof sweepTrustLookup>,
  recordFailure: (repository: ReconcileRepository, error: unknown, number?: number) => void,
  close: () => Promise<unknown>,
  orgId?: string,
) {
  // Re-stamped on every sweep so revoked write access reads untrusted
  // within one cycle; a failed lookup keeps the last stamp and retries.
  let authorTrusted: boolean | undefined;
  if (state.author !== undefined) {
    try {
      authorTrusted = await authorTrust(state.author);
    } catch (error) {
      recordFailure(repository, error, pullRequestNumber);
    }
  }
  for (const card of cards) {
    if (state.state === 'closed') continue;
    const metadata = { ...card.workItem.metadata, ...card.metadata };
    const statusChanged =
      metadata.state !== state.state || metadata.draft !== state.draft || metadata.merged !== state.merged;
    const authorChanged = state.author !== undefined && metadata.author !== state.author;
    const assigneesChanged = !sameStrings(metadata.assignees, state.assignees);
    const reviewersChanged = !sameStrings(metadata.requestedReviewers, state.requestedReviewers);
    const labelsChanged = !sameStrings(metadata.labels, state.labels);
    const trustStale = authorTrusted !== undefined && metadata.authorTrusted !== authorTrusted;
    const metadataChanged =
      statusChanged || authorChanged || assigneesChanged || reviewersChanged || labelsChanged || trustStale;
    const reconciliation = metadata[FACTORY_PULL_REQUEST_RECONCILIATION_KEY];
    if (!metadataChanged && reconciliation !== 'merged' && reconciliation !== 'closed') continue;
    try {
      await options.storage.syncCard({
        orgId: card.orgId,
        id: card.id,
        userId: 'factory-rule-dispatcher',
        patch: {
          metadata: reconciledPullRequestMetadata(
            state,
            reconciliation === 'merged' || reconciliation === 'closed' ? 'clear' : undefined,
            trustStale ? authorTrusted : undefined,
          ),
        },
      });
    } catch (error) {
      recordFailure(repository, error, pullRequestNumber);
    }
  }
  if (state.state !== 'closed') return;
  const cleanupFailures = new Set<string>();
  for (const card of cards) {
    if (workItemPhaseSemantics(toBoardSource(options.boards).forProject(card), card)?.kind !== 'terminal') continue;
    try {
      await options.storage.supersedeDecisionsForWorkItem({
        orgId: card.orgId,
        factoryProjectId: card.factoryProjectId,
        workItemId: card.id,
        supersededAt: new Date(),
      });
    } catch (error) {
      recordFailure(repository, error, pullRequestNumber);
      cleanupFailures.add(card.id);
    }
  }
  await close();
  await retireReconciledSubscriptions(options.integrationStorage, repository, pullRequestNumber, state.merged, orgId);
  for (const card of cards) {
    if (cleanupFailures.has(card.id)) continue;
    const trustStale = authorTrusted !== undefined && (card.metadata ?? {}).authorTrusted !== authorTrusted;
    try {
      await options.storage.syncCard({
        orgId: card.orgId,
        id: card.id,
        userId: 'factory-rule-dispatcher',
        patch: {
          metadata: reconciledPullRequestMetadata(state, 'settled', trustStale ? authorTrusted : undefined),
        },
      });
    } catch (error) {
      recordFailure(repository, error, pullRequestNumber);
    }
  }
}

/**
 * State-based safety net for merge signals: webhooks and event-log tailing
 * can miss a merge (cursor gaps, downtime, terminally failed decisions), so
 * this sweep compares still-open PR cards against actual GitHub state and
 * replays the merge through the normal rules ingress when they disagree.
 * Missed opens are {@link createGithubPullRequestDiscovery}'s, on its own cadence.
 */
export function createGithubPullRequestReconciler(
  options: GithubRulesOptions,
  fetchPullRequest: GithubPullRequestFetcher,
  emit?: (event: ParsedGithubWebhook, state: ReconcilePullRequestState) => Promise<void>,
): GithubPullRequestReconciler {
  const rules = new GithubRules(options);
  return async repositories => {
    const summary: ReconcileSweepSummary = {
      repositories: 0,
      checked: 0,
      merged: 0,
      closed: 0,
      failed: 0,
      errors: [],
    };
    const recordFailure = (repository: ReconcileRepository, error: unknown, pullRequestNumber?: number) => {
      summary.failed += 1;
      if (summary.errors.length < RECONCILE_ERROR_SAMPLE_LIMIT) {
        summary.errors.push({
          repository: repository.fullName,
          ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    const scoped = await linkedRepositories(options, repositories);
    summary.repositories = scoped.length;
    for (const repository of scoped) {
      // One broken repository (or a failing token exchange for its
      // installation) must not abort the sweep for the others.
      let cardsByNumber: Map<number, Card[]>;
      // Open pull requests attached to an issue's card. Their facts live on their own source, so
      // the sweep only replays a missed close; the rules settle the source and the card.
      let attachedOpen: Set<number>;
      let unanswered: Array<{ item: Card; author: string }>;
      try {
        const projects = await options.sourceControl.projectRepositories.listByExternalRepository({
          installationExternalId: String(repository.installationId),
          repositoryExternalId: String(repository.id),
        });
        if (projects.length === 0) continue;
        cardsByNumber = new Map<number, Card[]>();
        attachedOpen = new Set<number>();
        unanswered = [];
        for (const project of projects) {
          await rules.loadBoards(project);
          const items = await options.storage.listShared({
            orgId: project.orgId,
            factoryProjectId: project.factoryProjectId,
          });
          for (const item of items) {
            const unansweredAuthor = authorAwaitingTrust(item, repository);
            if (unansweredAuthor) unanswered.push({ item, author: unansweredAuthor });
            if (
              item.externalSource?.type !== 'pull-request' &&
              !isTerminalWorkItem(toBoardSource(options.boards).forProject(item), item)
            ) {
              for (const source of pullRequestSources(item)) {
                const number = attachedPullRequestNumber(source, repository);
                if (number !== undefined && !['closed', 'merged'].includes(source.state ?? ''))
                  attachedOpen.add(number);
              }
            }
            const pullRequestNumber = reconcilablePullRequestNumber(item, repository);
            if (!pullRequestNumber) continue;
            const metadata = { ...item.workItem.metadata, ...item.metadata };
            const reconciliation = metadata[FACTORY_PULL_REQUEST_RECONCILIATION_KEY];
            const reconciledOutcome = reconciledPullRequestOutcome(metadata);
            if (
              workItemPhaseSemantics(toBoardSource(options.boards).forProject(item), item)?.kind === 'terminal' &&
              reconciledOutcome !== undefined &&
              reconciliation === reconciledOutcome
            ) {
              continue;
            }
            const cards = cardsByNumber.get(pullRequestNumber) ?? [];
            cards.push(item);
            cardsByNumber.set(pullRequestNumber, cards);
          }
        }
      } catch (error) {
        recordFailure(repository, error);
        continue;
      }
      const authorTrust = sweepTrustLookup(options.github, repository);
      for (const { item, author } of emit ? [] : unanswered) {
        try {
          await options.storage.syncCard({
            orgId: item.orgId,
            id: item.id,
            userId: 'factory-rule-dispatcher',
            patch: { metadata: { authorTrusted: await authorTrust(author) } },
          });
        } catch (error) {
          recordFailure(repository, error);
        }
      }
      for (const [pullRequestNumber, cards] of cardsByNumber) {
        try {
          const state = await fetchPullRequest({
            installationId: repository.installationId,
            repository: repository.fullName,
            number: pullRequestNumber,
          });
          summary.checked += 1;
          if (!state) continue;
          if (emit) {
            await emit(reconciledPullRequestEvent(repository, pullRequestNumber, state), state);
          } else {
            await repairPullRequest(
              options,
              repository,
              pullRequestNumber,
              state,
              cards,
              authorTrust,
              recordFailure,
              () => rules.ingest(reconciledClosedEvent(repository, pullRequestNumber, state)),
            );
          }
          if (state.state !== 'closed') continue;
          if (state.merged) summary.merged += 1;
          else summary.closed += 1;
        } catch (error) {
          recordFailure(repository, error, pullRequestNumber);
        }
      }
      for (const pullRequestNumber of attachedOpen) {
        if (cardsByNumber.has(pullRequestNumber)) continue;
        try {
          const state = await fetchPullRequest({
            installationId: repository.installationId,
            repository: repository.fullName,
            number: pullRequestNumber,
          });
          summary.checked += 1;
          if (state?.state !== 'closed') continue;
          if (emit) await emit(reconciledPullRequestEvent(repository, pullRequestNumber, state), state);
          else {
            await rules.ingest(reconciledClosedEvent(repository, pullRequestNumber, state));
            await retireReconciledSubscriptions(
              options.integrationStorage,
              repository,
              pullRequestNumber,
              state.merged,
            );
          }
          if (state.merged) summary.merged += 1;
          else summary.closed += 1;
        } catch (error) {
          recordFailure(repository, error, pullRequestNumber);
        }
      }
    }
    return summary;
  };
}

/**
 * An installation can expose hundreds of repositories; only the ones actually
 * linked to a factory project can have cards, so sweeps scope to those up
 * front instead of probing each repository.
 */
async function linkedRepositories(
  options: GithubRulesOptions,
  repositories: ReconcileRepository[],
): Promise<ReconcileRepository[]> {
  const configured = new Set(
    (await options.sourceControl.projectRepositories.listConfiguredExternalKeys()).map(
      key => `${key.installationExternalId}\u0000${key.repositoryExternalId}`,
    ),
  );
  return repositories.filter(repository => configured.has(`${repository.installationId}\u0000${repository.id}`));
}

/** A non-terminal card that holds an open pull request but no longer records it as the one it has out. */

/**
 * Catches what the opened webhook (or its follow-up writes) missed, from the
 * open pull request list alone, so its GitHub cost is the listing's and does
 * not grow with the cards on the board:
 *
 * - an open pull request filed since the repository was linked that no card
 *   holds is replayed as its `opened` delivery, which files it;
 * - an open pull request whose authoring card lost its open mark (the write
 *   after the opening failed) is replayed the same way, which restores it.
 *
 * Both replays use one stable delivery id per pull request, so repeats in
 * later sweeps are absorbed by the ingress instead of filing a second card.
 */
export function createGithubPullRequestDiscovery(
  options: GithubRulesOptions,
  listOpenPullRequests: GithubOpenPullRequestLister,
  cards: CardSource = storageCards({ projects: options.projects, workItems: options.storage }),
  emit?: (event: ParsedGithubWebhook) => Promise<void>,
): GithubPullRequestDiscovery {
  const rules = new GithubRules(options);
  const boards = toBoardSource(options.boards);
  return async repositories => {
    const summary: GithubPullRequestDiscoverySummary = {
      repositories: 0,
      listed: 0,
      created: 0,
      repaired: 0,
      failed: 0,
      errors: [],
    };
    const recordFailure = (repository: ReconcileRepository, error: unknown, pullRequestNumber?: number) => {
      summary.failed += 1;
      if (summary.errors.length < RECONCILE_ERROR_SAMPLE_LIMIT) {
        summary.errors.push({
          repository: repository.fullName,
          ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    // The caller names each repository's projects once it read them: then they are all linked.
    const scoped = repositories.every(repository => repository.projects)
      ? repositories
      : await linkedRepositories(options, repositories);
    summary.repositories = scoped.length;
    for (const repository of scoped) {
      // Every pull request some card holds, terminal cards included, so discovery never re-mints one.
      const carded = new Set<number>();
      const unmarked = new Map<number, Card[]>();
      let orgId: string | undefined;
      let linkedAt: number;
      try {
        const projects =
          repository.projects ??
          (await options.sourceControl.projectRepositories.listByExternalRepository({
            installationExternalId: String(repository.installationId),
            repositoryExternalId: String(repository.id),
          }));
        if (projects.length === 0) continue;
        linkedAt = Math.min(...projects.map(project => project.projectRepository.createdAt.getTime()));
        orgId = projects[0]?.orgId;
        const items: Readonly<Card>[] = [];
        for (const project of projects) {
          items.push(...(await cards.cards({ orgId: project.orgId, factoryProjectId: project.factoryProjectId })));
        }
        // Whether a card is terminal is decided once a pull request needs it:
        // that takes the project's boards, which are read from storage.
        const authoring = (item: Card | undefined) =>
          item !== undefined &&
          item.externalSource?.type !== 'pull-request' &&
          typeof item.metadata?.openPullRequestNumber !== 'number';
        const byId = new Map(items.map(item => [item.id, item]));
        for (const item of items) {
          for (const source of pullRequestSources(item)) {
            const number = attachedPullRequestNumber(source, repository);
            if (number === undefined) continue;
            carded.add(number);
            if (authoring(item) && !['closed', 'merged'].includes(source.state ?? '')) {
              unmarked.set(number, [...(unmarked.get(number) ?? []), item]);
            }
          }
          const number = reconcilablePullRequestNumber(item, repository);
          if (number === undefined) continue;
          carded.add(number);
          const parent = item.parentWorkItemId ? byId.get(item.parentWorkItemId) : undefined;
          if (parent && authoring(parent) && !['closed', 'merged'].includes(item.workItem.state ?? '')) {
            unmarked.set(number, [...(unmarked.get(number) ?? []), parent]);
          }
        }
      } catch (error) {
        recordFailure(repository, error);
        continue;
      }
      let open: Array<PolledPullRequestState & { number: number }>;
      try {
        open = await listOpenPullRequests({
          installationId: repository.installationId,
          ...(orgId ? { orgId } : {}),
          repository: repository.fullName,
          // Linking never backfills: the link-time import owns the backlog filed before it.
          createdSince: linkedAt,
        });
      } catch (error) {
        recordFailure(repository, error);
        continue;
      }
      summary.listed += open.length;
      // Listed newest first, so a card holding several open pull requests is
      // restored to its newest, the one it would have out next.
      const restored = new Set<string>();
      for (const pullRequest of open) {
        try {
          if (!carded.has(pullRequest.number)) {
            if (emit) {
              await emit(reconciledPullRequestOpenedEvent(repository, pullRequest.number, pullRequest));
              continue;
            }
            const result = await rules.ingest(
              reconciledPullRequestOpenedEvent(repository, pullRequest.number, pullRequest),
            );
            if (result.status === 'committed') summary.created += 1;
            continue;
          }
          const unrestored = (unmarked.get(pullRequest.number) ?? []).filter(card => !restored.has(card.id));
          for (const card of unrestored) await rules.loadBoards(card);
          const candidate = await ownedUnmarkedCard(
            options,
            repository,
            pullRequest,
            unrestored.filter(card => !isTerminalWorkItem(boards.forProject(card), card)),
          );
          if (!candidate) continue;
          restored.add(candidate.id);
          if (emit) {
            await emit(reconciledPullRequestOpenedEvent(repository, pullRequest.number, pullRequest));
            continue;
          }
          await rules.ingest(reconciledPullRequestOpenedEvent(repository, pullRequest.number, pullRequest));
          const after = await options.storage.get({ orgId: candidate.orgId, id: candidate.id });
          if (after?.metadata?.openPullRequestNumber === pullRequest.number) summary.repaired += 1;
        } catch (error) {
          recordFailure(repository, error, pullRequest.number);
        }
      }
    }
    return summary;
  };
}

/**
 * The unmarked card an open pull request's replayed opening would mark: the
 * one Factory's provenance names, which is the only link a replay resolves
 * back to the authoring card once the pull request has its own Review card.
 * Decided from storage, so a card holding someone else's pull request (or one
 * a replay cannot restore) costs no replay, and no permission lookup, per sweep.
 */
async function ownedUnmarkedCard(
  options: GithubRulesOptions,
  repository: ReconcileRepository,
  pullRequest: PolledPullRequestState & { number: number },
  candidates: Card[],
): Promise<Card | undefined> {
  if (candidates.length === 0) return undefined;
  const provenance = await options.integrationStorage.subscriptions.listByTarget(
    provenanceTarget(repository.id, pullRequest.number),
    { status: 'active' },
  );
  return candidates.find(card =>
    provenance.some(
      subscription =>
        subscription.orgId === card.orgId &&
        pullRequestProvenance(subscription.data, card.factoryProjectId)?.workItemId === card.id,
    ),
  );
}

export function githubRulesOptions(
  github: GithubRulesIntegration,
  context: IntegrationContext,
): GithubRulesOptions | undefined {
  if (!context.runtime) return undefined;
  return {
    github,
    sourceControl: context.storage.sourceControl,
    integrationStorage: context.storage.generic,
    intake: context.storage.intake,
    projects: context.storage.projects,
    storage: context.runtime.workItems,
    configVersion: context.runtime.configVersion,
    boards: context.runtime.boards,
    ...(context.runtime.notRouted ? { notRouted: context.runtime.notRouted } : {}),
    ...(context.hooks?.onRepositoryPush ? { onRepositoryPush: context.hooks.onRepositoryPush } : {}),
  };
}

export function attachGithubRules(
  github: GithubRulesIntegration & { eventIntake?: GithubIntake },
  context: IntegrationContext,
  snapshot = false,
): ((event: ParsedGithubWebhook, options?: { orgIds?: readonly string[] }) => Promise<unknown>) | undefined {
  const options = githubRulesOptions(github, context);
  if (!options) return undefined;
  const rules = new GithubRules(options);
  return (event, ingestOptions) =>
    (event.event === 'issues' || event.event === 'pull_request') && github.eventIntake
      ? github.eventIntake.accept(event, snapshot, ingestOptions)
      : rules.ingest(event, ingestOptions);
}
