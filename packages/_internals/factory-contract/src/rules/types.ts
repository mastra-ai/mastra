import type { ActivityEvent, BoardEventFacts } from '../boards/board-events.js';
import type { ExternalWorkItemSource } from '../work-items/external-source.js';
import type { WorkItemRow } from '../work-items/work-item-rows.js';

export type WorkItemSource =
  | 'github-issue'
  | 'github-pr'
  | 'gitlab-issue'
  | 'gitlab-pr'
  | 'linear-issue'
  | 'jira-issue'
  | 'incidentio-follow-up'
  | 'github-dependabot-alert'
  | 'vanta-vulnerability'
  | 'detail-finding'
  | 'platform-alert'
  | 'manual';

export function externalSourceForWorkItem(
  source: WorkItemSource,
  sourceKey: string,
  url?: string,
): ExternalWorkItemSource {
  const [integrationId, type] =
    source === 'github-pr'
      ? ['github', 'pull-request']
      : source === 'github-issue'
        ? ['github', 'issue']
        : source === 'gitlab-pr'
          ? ['gitlab', 'pull-request']
          : source === 'gitlab-issue'
            ? ['gitlab', 'issue']
            : source === 'linear-issue'
              ? ['linear', 'issue']
              : source === 'jira-issue'
                ? ['jira', 'issue']
                : source === 'incidentio-follow-up'
                  ? ['incidentio', 'issue']
                  : source === 'github-dependabot-alert'
                    ? ['github', 'dependabot-alert']
                    : source === 'vanta-vulnerability'
                      ? ['vanta', 'vulnerability']
                      : source === 'detail-finding'
                        ? ['detail', 'finding']
                        : source === 'platform-alert'
                          ? ['mastra-alerts', 'alert']
                          : ['factory', 'manual'];
  return { integrationId, type, externalId: sourceKey, ...(url ? { url } : {}) };
}

/** The source label that holds an issue at rest until a maintainer decides; compared lowercased. */
export const NEEDS_APPROVAL_LABEL = 'status: needs approval';

/** Request-changes rounds from self-review before the card parks in Intake for a person. */
export const SELF_REVIEW_ROUND_LIMIT = 3;
export const AUTO_TRIAGED_LABEL = 'status: auto-triaged';

// The label only holds a card nobody accepted yet (`awaitsAcceptance`, see the boards'
// `awaitsAcceptance`): once a person moves it into a working lane, the label is stale until the
// source catches up (Factory removes it on that move).
export function needsApproval(
  item: { workItem: Pick<WorkItemRow, 'labels'>; stages?: readonly string[] },
  awaitsAcceptance: (stage: string) => boolean,
): boolean {
  const labels = item.workItem.labels;
  if (!Array.isArray(labels)) return false;
  return (
    labels.some(label => typeof label === 'string' && label.toLowerCase() === NEEDS_APPROVAL_LABEL) &&
    (item.stages ?? []).every(awaitsAcceptance)
  );
}

export function workItemSource(source: ExternalWorkItemSource | null): WorkItemSource {
  if (!source) return 'manual';
  if (source.integrationId === 'linear') return 'linear-issue';
  if (source.integrationId === 'gitlab') return source.type === 'pull-request' ? 'gitlab-pr' : 'gitlab-issue';
  if (source.integrationId === 'jira') return 'jira-issue';
  if (source.integrationId === 'incidentio') return 'incidentio-follow-up';
  if (source.integrationId === 'vanta') return 'vanta-vulnerability';
  if (source.integrationId === 'detail') return 'detail-finding';
  if (source.integrationId === 'mastra-alerts') return 'platform-alert';
  // Only GitHub, GitLab, Linear, Jira, and incident.io have provider-specific
  // rules; anything else (a Slack thread, say) is a plain work item, not a
  // mislabeled GitHub issue.
  if (source.integrationId !== 'github') return 'manual';
  if (source.type === 'dependabot-alert') return 'github-dependabot-alert';
  return source.type === 'pull-request' ? 'github-pr' : 'github-issue';
}

/** The card's author is inside the write-access circle, or the card is Factory's own PR. */
export function authorTrusted(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.authorTrusted === true || metadata?.factoryAuthored === true;
}

// Authored outside the write-access circle: a missing trust stamp fails closed until
// the reconcile sweep backfills it, and Factory's own PRs pass through `factoryAuthored`.
export function externallyAuthored(item: { source: string; metadata: Record<string, unknown> | null }): boolean {
  if (!['github-pr', 'github-issue', 'gitlab-pr', 'gitlab-issue'].includes(item.source)) return false;
  return !authorTrusted(item.metadata);
}

export function externallyAuthoredWorkItem(item: {
  externalSource: ExternalWorkItemSource | null;
  metadata: Record<string, unknown> | null;
}): boolean {
  return externallyAuthored({ source: workItemSource(item.externalSource), metadata: item.metadata });
}

/** A phase key on the card's board. Boards name their own phases; Factory reads none of them by name. */
export type FactoryRuleStage = string;

export const FACTORY_TRIAGE_TYPES = [
  'bug',
  'feature request',
  'docs',
  'question/support',
  'maintenance',
  'duplicate',
  'resolved',
  'invalid',
  'spam',
  'out-of-scope',
  'other',
] as const;
export type FactoryTriageType = (typeof FACTORY_TRIAGE_TYPES)[number];

export function isFactoryTriageType(value: unknown): value is FactoryTriageType {
  return typeof value === 'string' && FACTORY_TRIAGE_TYPES.some(type => type === value);
}

/** A board id. */
export type FactoryRuleBoard = string;

export const FACTORY_RULE_SOURCES = [
  'issue',
  'pullRequest',
  'gitlabIssue',
  'gitlabPullRequest',
  'linearIssue',
  'jiraIssue',
  'incidentioFollowUp',
  'dependabotAlert',
  'vantaVulnerability',
  'detailFinding',
  'platformAlert',
  'manual',
] as const;
export type FactoryRuleSource = (typeof FACTORY_RULE_SOURCES)[number];

export const FACTORY_GITHUB_EVENTS = [
  'issueOpened',
  'issueEdited',
  'issueClosed',
  'issueReopened',
  'issueCommentCreated',
  'issueCommentEdited',
  'issueCommentDeleted',
  'pullRequestOpened',
  'pullRequestUpdated',
  'pullRequestCommentCreated',
  'pullRequestReviewRequested',
  'pullRequestReviewSubmitted',
  'pullRequestMerged',
  'pullRequestClosed',
  'pullRequestReopened',
] as const;
export type FactoryGithubEventName = (typeof FACTORY_GITHUB_EVENTS)[number];

export const FACTORY_GITLAB_EVENTS = [
  'issueOpened',
  'issueUpdated',
  'issueClosed',
  'issueReopened',
  'issueCommented',
  'mergeRequestOpened',
  'mergeRequestUpdated',
  'mergeRequestCommented',
  'mergeRequestMerged',
  'mergeRequestClosed',
] as const;
export type FactoryGitLabEventName = (typeof FACTORY_GITLAB_EVENTS)[number];

export const FACTORY_LINEAR_EVENTS = ['issueObserved', 'issueClosed'] as const;
export type FactoryLinearEventName = (typeof FACTORY_LINEAR_EVENTS)[number];

export const FACTORY_JIRA_EVENTS = ['issueObserved', 'issueClosed'] as const;
export type FactoryJiraEventName = (typeof FACTORY_JIRA_EVENTS)[number];

export const FACTORY_INCIDENTIO_EVENTS = ['followUpObserved', 'followUpClosed'] as const;
export type FactoryIncidentioEventName = (typeof FACTORY_INCIDENTIO_EVENTS)[number];

export const FACTORY_DEPENDABOT_EVENTS = ['alertObserved', 'alertClosed'] as const;
export type FactoryDependabotEventName = (typeof FACTORY_DEPENDABOT_EVENTS)[number];
export const FACTORY_VANTA_EVENTS = ['vulnerabilityObserved', 'vulnerabilityClosed'] as const;
export type FactoryVantaEventName = (typeof FACTORY_VANTA_EVENTS)[number];
export const FACTORY_PLATFORM_ALERT_EVENTS = [
  'alertOpened',
  'alertRefired',
  'alertSeverityRaised',
  'alertResolved',
  'alertThreadLinked',
] as const;
export type FactoryPlatformAlertEventName = (typeof FACTORY_PLATFORM_ALERT_EVENTS)[number];

export type FactoryRuleJsonValue =
  | null
  | boolean
  | number
  | string
  | FactoryRuleJsonValue[]
  | { [key: string]: FactoryRuleJsonValue };

export interface FactoryRuleItemContext {
  workItem: WorkItemRow;
  id: string;
  source: WorkItemSource;
  sourceKey: string | null;
  parentWorkItemId: string | null;
  title: string;
  url: string | null;
  stages: readonly string[];
  /**
   * @deprecated Factory no longer records triage acceptance; this is the value stamped on older
   * cards, and `null` for every card since. A person moving the card on is the approval.
   */
  acceptedAt: Date | null;
  /** Factory-owned process state and trust stamps. */
  metadata: Record<string, unknown> | null;
}

export type FactoryRuleActor =
  | { type: 'human'; id: string }
  | { type: 'agent'; bindingId: string; role: string }
  | {
      type: 'github';
      login: string;
      trusted: boolean;
      factoryAuthored: boolean;
      /**
       * Whether GitHub typed the sender as a person (`User`), not an app or bot.
       * Absent on events Factory synthesizes itself and on actors recorded before
       * it existed: neither says a person sent them.
       */
      human?: boolean;
    }
  | { type: 'gitlab'; username: string; trusted: boolean; factoryAuthored: boolean }
  | { type: 'system'; id: string };

export interface FactoryRuleIngressIdentity {
  type:
    | 'human'
    | 'agent'
    | 'toolResult'
    | 'github'
    | 'gitlab'
    | 'linear'
    | 'jira'
    | 'incidentio'
    | 'vanta'
    | 'platform-alert'
    | 'rule';
  id: string;
}

export interface FactoryRuleCausalEntry {
  ingressId: string;
  decisionType: FactoryCommitDecision['type'];
}

/** The phase a card sits in, as its board declares it. */
export interface FactoryRulePhaseContext {
  id: string;
  kind: 'resting' | 'working' | 'terminal';
  /** Session context a working phase runs in; absent for resting and terminal phases. */
  context?: string;
  /** @deprecated Use `context`. */
  role?: string;
  /** Phases the card may move to from here. */
  nextPhases: readonly string[];
}

export interface FactoryRuleContextBase {
  tenant: { orgId: string; projectId: string };
  actor: FactoryRuleActor;
  ingress: FactoryRuleIngressIdentity;
  cause: string;
  causalChain: readonly FactoryRuleCausalEntry[];
  configVersion: string;
}

export interface FactoryBoundRuleContext extends FactoryRuleContextBase {
  item: FactoryRuleItemContext;
  board: FactoryRuleBoard;
  itemRevision: number;
}

export interface FactoryStageRuleContext extends FactoryBoundRuleContext {
  source: FactoryRuleSource;
  stage: FactoryRuleStage;
  fromStage: FactoryRuleStage;
  toStage: FactoryRuleStage;
}

export interface FactoryToolResultRuleContext extends FactoryBoundRuleContext {
  toolName: string;
  threadId: string;
  assistantMessageId: string;
  toolCallId: string;
  result: {
    status: 'success' | 'error';
    value: FactoryRuleJsonValue;
  };
}

export interface FactoryGithubRuleContext extends FactoryRuleContextBase {
  /** The status change this delivery reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** The phases the card's board runs its pull request loop through; absent without a card. */
  flow?: FactoryRuleBoardFlow;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  /** Where a new card is filed before the project's intake routes place it. */
  intake?: FactoryRuleIntakeTarget;
  /**
   * Set on the one evaluation per pull request delivery that files the pull
   * request's own Review card. Opening a pull request concerns two cards — that
   * Review card and the Work item that authored the pull request — so the rule
   * answers for the two separately: the arrival carries this flag and is
   * committed against the authoring item when resolution found one, which is
   * what links the new card to it, while the authoring item's own evaluation
   * leaves the flag unset.
   */
  pullRequestIntake?: boolean;
  /**
   * Set on both evaluations of a pull request's first sighting when it belongs on an existing
   * card: the Work card that authored it (`authored`), or the card of the issue a trusted author's
   * pull request says it closes (`closes`). The pull request is filed on that card as one more
   * source rather than on a card of its own.
   */
  pullRequestHome?: FactoryPullRequestHome;
  event: FactoryGithubEventName;
  deliveryId: string;
  factory: { createdAt: string };
  /** `installationId` is the GitHub App installation the delivery arrived through. */
  repository: { id: number; fullName: string; installationId?: number };
  issue?: {
    number: number;
    title: string;
    url: string;
    createdAt?: string;
    updatedAt?: string;
    assignees?: string[];
    labels?: string[];
    state?: 'open' | 'closed';
    author?: string;
    /** GitHub close reason: `completed`, `not_planned`, or `duplicate`. */
    stateReason?: string;
  };
  issueChange?: { title: boolean; body: boolean };
  issueComment?: {
    id: number;
    body?: string;
    url?: string;
    author?: string;
    authorType?: string;
    createdAt?: string;
    updatedAt?: string;
  };
  pullRequest?: {
    number: number;
    title: string;
    url: string;
    createdAt?: string;
    state: 'open' | 'closed';
    draft: boolean;
    merged: boolean;
    assignees?: string[];
    requestedReviewers?: string[];
    labels?: string[];
    author?: string;
    factoryAuthored: boolean;
    headBranch: string;
    /** Lowercase head commit SHA, when the delivery carries one. */
    headSha?: string;
    baseBranch: string;
  };
  /** Present on `pullRequestReviewRequested`: who review was (re-)requested from. */
  reviewRequest?: { reviewer: string; factoryReviewer: boolean };
  /** Present when a PR comment uses Factory's exact review command. */
  reviewCommand?: { command: 'review' | 're-review'; target: string };
  /**
   * Present on `pullRequestReviewSubmitted`: the review that was just posted, or a
   * request-changes review whose body was edited to a new Factory verdict.
   */
  review?: { id: number; state: string; url: string; author?: string; body?: string };
}

/**
 * Where an integration files a new card: the default board's initial phase. The project's intake
 * routes then decide where the card goes; the board and phase a rule names don't. Absent when the
 * default board is not installed.
 */
export interface FactoryRuleIntakeTarget {
  board: string;
  initialPhase: string;
}

/**
 * Where a source-closed rule moves the card, from the `sourceClosed` mapping its installed board
 * declares. Absent when the card's board is not installed or declares no mapping.
 */
export interface FactoryRuleBoardClosure {
  /** Title of the card's board, for messages. */
  boardTitle: string;
  /** Terminal phase for a source that was completed. */
  completed: FactoryRuleBoardClosurePhase;
  /** Terminal phase for a source that was canceled or not planned. */
  canceled: FactoryRuleBoardClosurePhase;
  /** Whether the card already sits in a terminal phase of its board. */
  itemTerminal: boolean;
}

export interface FactoryRuleBoardClosurePhase {
  phase: string;
  title: string;
}

/**
 * The phases a card's board runs its pull request loop through, read from what each phase declares
 * (see `boardFlow`). Every field is absent when the board has no such phase.
 */
export interface FactoryRuleBoardFlow {
  /** Where a card on the board rests before work starts and goes back to when its pull request is abandoned. */
  readonly initialPhase?: string;
  /** Phase that takes pull requests: reviews them, records verdicts on them, and re-reviews pushes. */
  readonly pullRequestReview?: string;
  /** Working phase that sorts new cards before anyone accepts them: on a board that builds, the first one that neither builds nor reviews. */
  readonly triage?: string;
  /** Working phase that reviews the builder's branch before a pull request opens. */
  readonly selfReview?: string;
  /** Working phase that builds the change and opens the pull request. */
  readonly build?: string;
  /** Seat that runs {@link build}; pull request feedback wakes it. */
  readonly buildRole?: string;
  /** Terminal phase a merge finishes the card in: the board's `sourceClosed.completed`, else its first terminal phase. */
  readonly completed?: Readonly<FactoryRuleBoardClosurePhase>;
  /** Terminal phase a pull request closed unmerged ends its own card in: `sourceClosed.canceled`, else the next terminal phase. */
  readonly canceled?: Readonly<FactoryRuleBoardClosurePhase>;
}

export interface FactoryGitLabRuleContext extends FactoryRuleContextBase {
  /** The status change this delivery reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** The phases the card's board runs its pull request loop through; absent without a card. */
  flow?: FactoryRuleBoardFlow;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  intake?: FactoryRuleIntakeTarget;
  /** Set on a merge request's first sighting when it is filed on an existing card instead of its own. */
  pullRequestHome?: FactoryPullRequestHome;
  event: FactoryGitLabEventName;
  deliveryId: string;
  factory: { createdAt: string };
  repository: { id: number; fullName: string; host: string };
  issue?: {
    number: number;
    sourceKey: string;
    title: string;
    url: string;
    createdAt?: string;
    updatedAt?: string;
    assignees?: string[];
    labels?: string[];
    labelColors?: Record<string, string>;
    state?: 'open' | 'closed';
    author?: string;
    authorTrusted: boolean;
  };
  note?: {
    id: number;
    body?: string;
    url?: string;
    author?: string;
    createdAt?: string;
    updatedAt?: string;
  };
  mergeRequest?: {
    number: number;
    sourceKey: string;
    title: string;
    url: string;
    createdAt?: string;
    state: 'open' | 'closed';
    draft: boolean;
    merged: boolean;
    assignees?: string[];
    reviewers?: string[];
    labels?: string[];
    labelColors?: Record<string, string>;
    author?: string;
    authorTrusted: boolean;
    factoryAuthored: boolean;
    headBranch: string;
    baseBranch: string;
  };
}

export interface FactoryLinearRuleContext extends FactoryRuleContextBase {
  /** The status change this delivery reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** The phases the card's board runs its pull request loop through; absent without a card. */
  flow?: FactoryRuleBoardFlow;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  /** Where a new card is filed before the project's intake routes place it. */
  intake?: FactoryRuleIntakeTarget;
  event: FactoryLinearEventName;
  issue: {
    id: string;
    identifier: string;
    title: string;
    url: string;
    state: string;
    stateType: string;
    priorityLabel: string;
    assignee: string | null;
    creator: string | null;
    team: string | null;
    labels: readonly string[];
    createdAt: string;
    updatedAt: string;
    sourceId?: string | null;
    projectId?: string | null;
  };
}

export interface FactoryJiraRuleContext extends FactoryRuleContextBase {
  /** The status change this delivery reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** The phases the card's board runs its pull request loop through; absent without a card. */
  flow?: FactoryRuleBoardFlow;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  /** Where a new card is filed before the project's intake routes place it. */
  intake?: FactoryRuleIntakeTarget;
  event: FactoryJiraEventName;
  issue: {
    /** Stable issue reference — the direct integration's Jira id or the Platform-encoded issue reference. */
    id: string;
    identifier: string;
    title: string;
    url: string;
    state: string;
    stateType: string;
    priorityLabel: string;
    assignee: string | null;
    author: string | null;
    project: string | null;
    site: string | null;
    labels: readonly string[];
    createdAt: string;
    updatedAt: string;
  };
}

export interface FactoryIncidentioRuleContext extends FactoryRuleContextBase {
  /** The status change this delivery reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** The phases the card's board runs its pull request loop through; absent without a card. */
  flow?: FactoryRuleBoardFlow;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  /** Where a new card is filed before the project's intake routes place it. */
  intake?: FactoryRuleIntakeTarget;
  event: FactoryIncidentioEventName;
  issue: {
    /** Stable item reference — the prefixed incident.io follow-up id the intake feed serves as `id`. */
    id: string;
    identifier: string;
    title: string;
    url: string;
    state: string;
    stateType: string;
    priorityLabel: string;
    assignee: string | null;
    author: string | null;
    /** Reference of the incident this follow-up belongs to, when available. */
    incident: string | null;
    labels: readonly string[];
    createdAt: string;
    updatedAt: string;
  };
}

export interface FactoryDependabotRuleContext extends FactoryRuleContextBase {
  /** The status change this sync reports, named the same for every provider; absent for other events. */
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  /** Where the card's board sends it when its tracked source closes. */
  boardClosure?: FactoryRuleBoardClosure;
  /** What the card's current phase means on its board; absent without a card or when the board does not declare the phase. */
  phase?: FactoryRulePhaseContext;
  /** Where a new card is filed before the project's intake routes place it. */
  intake?: FactoryRuleIntakeTarget;
  event: FactoryDependabotEventName;
  alert: {
    /** Stable alert reference — `owner/repo#dependabot-<number>`. */
    id: string;
    number: number;
    repository: string;
    title: string;
    url: string;
    /** `open`, `dismissed`, `fixed`, or `auto_dismissed`. */
    state: string;
    severity: string | null;
    packageName: string | null;
    ecosystem: string | null;
    manifestPath: string | null;
    /** Markdown writeup for the card's description. */
    description: string | null;
    ghsaId: string | null;
    cveId: string | null;
    labels: readonly string[];
    createdAt: string;
    updatedAt: string;
  };
}

export interface FactoryVantaRuleContext extends FactoryRuleContextBase {
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  boardClosure?: FactoryRuleBoardClosure;
  phase?: FactoryRulePhaseContext;
  intake?: FactoryRuleIntakeTarget;
  event: FactoryVantaEventName;
  vulnerability: {
    /** Vanta vulnerability id — one card per vulnerability, not per advisory. */
    id: string;
    /** Advisory name, e.g. `CVE-2026-118764` or `AIKIDO-2026-54683`. */
    name: string;
    title: string;
    description: string | null;
    url: string | null;
    /** `open`, or `resolved` once Vanta no longer lists it as active. */
    state: 'open' | 'resolved';
    severity: string | null;
    packageIdentifier: string | null;
    fixable: boolean | null;
    remediateBy: string | null;
    labels: readonly string[];
    createdAt: string;
  };
}

/** A Mastra Alerts event as Platform's alert event log carries it (no secrets). */
export interface PlatformAlertEvent {
  eventId: string;
  type: 'alert.opened' | 'alert.severity_raised' | 'alert.resolved' | 'alert.thread_linked';
  occurredAt: string;
  organizationId: string;
  incident: {
    id: string;
    fingerprint: string;
    eventType: string;
    severity: 'info' | 'warning' | 'error' | 'critical';
    openedAt: string;
    resolvedAt: string | null;
    eventCount: number;
  };
  /** What a card is keyed on: the rule (re-fires land on one card), else the fingerprint. */
  workKey: { kind: 'rule'; ruleId: string } | { kind: 'fingerprint'; fingerprint: string };
  projectId: string | null;
  region: 'us' | 'eu';
  product?: string;
  environmentName?: string;
  serviceId?: string;
  rule?: { id: string; name: string; conditionSummary: string; windowSeconds: number; url: string };
  summary: string;
  repo?: { owner: string; name: string; defaultBranch: string; projectRoot?: string };
  slack?: { teamId: string; channelId: string; ts: string };
  capped?: true;
}

export interface FactoryPlatformAlertRuleContext extends FactoryRuleContextBase {
  boardEvent?: BoardEventFacts;
  item?: FactoryRuleItemContext;
  board?: FactoryRuleBoard;
  itemRevision?: number;
  boardClosure?: FactoryRuleBoardClosure;
  phase?: FactoryRulePhaseContext;
  intake?: FactoryRuleIntakeTarget;
  event: FactoryPlatformAlertEventName;
  alert: PlatformAlertEvent;
  /** The source key a new card files under: the work key plus its generation. */
  sourceKey: string;
  /** The card this alert's previous generation filed, when a re-fire came after the cooldown. */
  previousCardId?: string;
  /** Lowest severity that files a card. */
  severityFloor: PlatformAlertEvent['incident']['severity'];
}

export type FactoryRuleHandler<TContext> = (
  context: Readonly<TContext>,
) => FactoryRuleDecision | void | Promise<FactoryRuleDecision | void>;

export type FactoryRuleRejectionCode =
  | 'forbidden'
  | 'invalid_transition'
  | 'missing_binding'
  | 'stale'
  | 'timeout'
  | 'rule_error'
  | 'causal_depth_exceeded'
  | 'repeated_transition'
  | 'approval_required'
  /** A person moved a card into a phase that may start a run while a run is in flight on it or queued for it. */
  | 'card_busy';

export interface FactoryRuleRejectDecision {
  type: 'reject';
  code: FactoryRuleRejectionCode;
  reason: string;
}

interface FactoryCommitDecisionBase {
  idempotencyKey: string;
}

export interface FactoryTransitionDecision extends FactoryCommitDecisionBase {
  type: 'transition';
  board: FactoryRuleBoard;
  stage: FactoryRuleStage;
  /**
   * Delivered to the item's active session (waking it if idle) after the
   * transition commits. Skipped when the item has no active run binding, so
   * informational messages never fail the transition.
   */
  message?: { text: string; role?: string };
  /**
   * Runs the stage's entry rules even when the item is already in that stage.
   * A transition to the current stage is normally inert, because most callers
   * are correcting a board into a state it already holds. Re-entry is for the
   * opposite case: the stage's work is in flight and has been invalidated, so
   * it has to start over.
   */
  reenter?: boolean;
  /**
   * Waits until no run is in flight on the item, then moves it, so a run underway (a review that
   * has yet to record its verdict, say) is not pulled out of its phase mid-run.
   */
  afterRun?: boolean;
  /**
   * The status event this move answers. The project's intake routes on the card's board then
   * decide where the card goes instead, and this move applies only when no route on the board
   * handles the event; a route that does, even a disabled one, owns it. Factory drops the tag
   * from a decision returned by an explicit override on the integration's `rules`, so that
   * override's move always applies; a board handler's tagged move still goes to the routes.
   */
  event?: BoardEventFacts;
}

/**
 * Hands a status event on an existing card to the project's intake routes: the first enabled
 * route on the card's board whose `on` names the event and whose `when` matches moves the card.
 * Integrations add it when no rule decided anything for the delivery; nothing moves when no
 * route matches.
 */
export interface FactoryRouteEventDecision extends FactoryCommitDecisionBase {
  type: 'routeEvent';
  event: BoardEventFacts;
  /**
   * An update the card's own session made (its labels or assignees, set through Factory): held
   * until the session's run ends, then combined with the session's other updates into one event.
   */
  fromCardSession?: true;
}

/**
 * Tells the card's live session that its source saw activity, such as a new
 * comment or an edit. It carries pointers only: the dispatcher writes the
 * message from these fields, so no provider text (a comment body, a title)
 * ever reaches the session through it. Without a live session it is dropped.
 */
export interface FactorySignalActivityDecision extends FactoryCommitDecisionBase {
  type: 'signalActivity';
  event: ActivityEvent;
  /** The source's own reference, such as `acme/app#12`. */
  reference: string;
  url: string;
  author?: string;
  authorTrusted: boolean;
  /**
   * What an idle session does with it. Defaults to `wake`; `persist` leaves it
   * in the session's notifications without starting a run, for sources whose
   * own comments Factory cannot tell apart from other people's. Activity from an
   * untrusted author always persists.
   */
  idleBehavior?: 'wake' | 'persist';
}

/** The existing card a pull or merge request is filed on; see `pullRequestHome`. */
export interface FactoryPullRequestHome {
  workItemId: string;
  reason: 'authored' | 'closes';
  /** The other unfinished cards of issues it closes: they link to it without holding it. */
  alsoCloses?: string[];
}

export interface FactoryUpsertLinkedWorkItemDecision extends FactoryCommitDecisionBase {
  type: 'upsertLinkedWorkItem';
  board: FactoryRuleBoard;
  source: WorkItemSource;
  sourceKey: string;
  title: string;
  /** The new card's own description. Only seeds a card being created; an existing card's is left alone. */
  description?: string;
  url: string | null;
  stage: FactoryRuleStage;
  /**
   * File the card at `stage` as its first entry and run none of the board's
   * phase rules for it — no arrival, no destination entry. The card is filed
   * (or, if it already exists, moved) and left parked for a person; nothing is
   * started for it. For external records that arrive already past the board's
   * first step: a GitHub issue whose triage is already recorded, for instance.
   *
   * Placement is the whole decision. An existing card it reaches is moved to
   * that stage through the same relocation the label routes use, and its
   * metadata is left alone.
   */
  skipRules?: boolean;
  /**
   * File the pull or merge request on this existing card, the one that authored it, as one more
   * source instead of on a card of its own. Applies only when no card holds the record yet and
   * the card is still open on Work; otherwise the record is filed as usual.
   */
  attachTo?: { workItemId: string };
  /**
   * The card of the issue this pull or merge request closes. When no card holds the record yet and
   * that card is unfinished, the record links to it, whoever authored it, and the card gets a
   * `pull_request.opened` for its board's card-move rules; otherwise it is filed as usual.
   */
  closesIssue?: { workItemId: string };
  metadata?: Record<string, FactoryRuleJsonValue>;
}

interface FactoryInvokeSkillDecisionBase extends FactoryCommitDecisionBase {
  type: 'invokeSkill';
  role: string;
  /**
   * The agent the run is for, when the phase names another than Factory's code agent
   * (`runner.agentId`). Factory runs only its own agent: its dispatcher fails a run that names
   * another. Absent on a run for the code agent.
   */
  agentId?: string;
  arguments?: string;
  precedingMessage?: string;
  cancelInFlight?: boolean;
  /**
   * Start this run even when the card was moved by the agent already running in
   * this role's session. The prompt starts once that agent's run ends, in a fresh
   * run with this role's tools, so a phase that shares its context with the one
   * before it still gets its own work.
   * Without it, an agent's own move into a phase of its role starts nothing.
   */
  startsAfterOwnMove?: boolean;
  /**
   * Set by older releases on a run queued by a card move on an outside author's pull request
   * event: the dispatcher still parks one for approval. Nothing new sets it; routes decide such
   * events with `actor.trusted`.
   */
  untrustedPullRequestEvent?: boolean;
  /**
   * Pursue the run's work as a goal: the session's thread holds `objective` until the card
   * leaves the phase, and the agent's goal judge keeps the run going until it is met.
   */
  goal?: { objective: string; maxRuns?: number };
}

/**
 * Starting an agent run. Most runs activate a skill, because the skill carries
 * the handoff contract later rules match on. A run whose completion is already
 * signalled some other way — Building finishes by opening a pull request, which
 * arrives as its own event — needs no contract, so it can carry a plain prompt
 * instead of an otherwise empty skill.
 */
export type FactoryInvokeSkillDecision = FactoryInvokeSkillDecisionBase &
  (
    | {
        skillName: string;
        prompt?: never;
        /**
         * Same-stage re-entry: the skill is already active in the card's live session,
         * so deliver a compact continuation that references it by name and carries only
         * the fresh arguments, instead of re-pasting the whole skill document. Only valid
         * for named-skill decisions — a plain prompt run has no active skill to resume.
         */
        resume?: boolean;
      }
    | { prompt: string; skillName?: never; resume?: never }
  );

export interface FactorySendMessageDecision extends FactoryCommitDecisionBase {
  type: 'sendMessage';
  /** Omitted: the card's live session, whichever seat holds it. Required with `prepareBinding`. */
  role?: string;
  message: string;
  priority?: 'medium' | 'high' | 'urgent';
  idleBehavior?: 'persist' | 'wake';
  prepareBinding?: boolean;
  /**
   * Set by older releases on a message answering an outside author's pull request event: the
   * dispatcher still parks one for approval. Nothing new sets it.
   */
  untrustedPullRequestEvent?: boolean;
}

export interface FactoryNotifyDecision extends FactoryCommitDecisionBase {
  type: 'notify';
  title: string;
  body?: string;
  level?: 'info' | 'warning' | 'error';
}

/**
 * Dismisses Factory change requests an approval has superseded on a GitHub
 * pull request. Only reviews carrying Factory's `Verdict: request changes`
 * marker from an identity other than the approving one are dismissed.
 */
export interface FactoryDismissStaleReviewsDecision extends FactoryCommitDecisionBase {
  type: 'dismissStaleReviews';
  installationId: number;
  /** The org whose rule decided it, so the installation is reached through that org's GitHub mode. */
  orgId?: string;
  repository: string;
  pullRequestNumber: number;
  approvingReviewId: string;
  approvingAuthor: string;
}

export type FactoryCommitDecision =
  | FactoryTransitionDecision
  | FactoryRouteEventDecision
  | FactorySignalActivityDecision
  | FactoryDismissStaleReviewsDecision
  | FactoryUpsertLinkedWorkItemDecision
  | FactoryInvokeSkillDecision
  | FactorySendMessageDecision
  | FactoryNotifyDecision;

export type FactoryRuleDecision = FactoryRuleRejectDecision | FactoryCommitDecision;

export interface FactoryTransitionResultAccepted {
  status: 'accepted';
  transitionId: string;
  itemId: string;
  revision: number;
  stage: FactoryRuleStage;
  decisions: FactoryCommitDecision[];
}

export interface FactoryTransitionResultRejected {
  status: 'rejected';
  transitionId: string;
  itemId: string;
  code: FactoryRuleRejectionCode;
  reason: string;
}

export type FactoryTransitionResult = FactoryTransitionResultAccepted | FactoryTransitionResultRejected;

export function factoryRuleSourceForWorkItem(source: WorkItemSource): FactoryRuleSource {
  switch (source) {
    case 'github-issue':
      return 'issue';
    case 'github-pr':
      return 'pullRequest';
    case 'gitlab-issue':
      return 'gitlabIssue';
    case 'gitlab-pr':
      return 'gitlabPullRequest';
    case 'linear-issue':
      return 'linearIssue';
    case 'jira-issue':
      return 'jiraIssue';
    case 'incidentio-follow-up':
      return 'incidentioFollowUp';
    case 'github-dependabot-alert':
      return 'dependabotAlert';
    case 'vanta-vulnerability':
      return 'vantaVulnerability';
    case 'detail-finding':
      return 'detailFinding';
    case 'platform-alert':
      return 'platformAlert';
    case 'manual':
      return 'manual';
  }
}
