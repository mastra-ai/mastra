import { createHash } from 'node:crypto';
import {
  FACTORY_DISPATCH_FAILURE_CODES,
  externalSourceForWorkItem,
  FACTORY_TRIAGE_TYPES,
  primarySource,
} from '@internal/factory-contract';
/**
 * Factory work-items storage domain.
 *
 * Work items belong to a first-class Factory project. External intake items use
 * a provider-neutral source reference; manual work items have no source.
 * Stage history is server-owned, while session and metadata patches merge
 * atomically so concurrent actors do not overwrite each other. The authoritative
 * Factory transition path keeps one exclusive current stage per item.
 */

import type {
  FactoryDispatchFailureCode,
  ExternalWorkItemSource,
  FactoryTriageType,
  WorkItemRow as ProviderWorkItemRow,
  WorkItemSource,
  WorkItemSourceRow,
} from '@internal/factory-contract';
import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, CollectionWhere, FactoryStorageOps } from '@mastra/core/storage';
import { factoryDispatchFailureMetadata } from '../../../rules/dispatch-errors.js';
import { splitCardMetadata, workItemProviderAdapter } from '../../../work-items/providers/index.js';
import {
  copyLegacyRows,
  migrateWorkItemSplit,
  readLegacyWatermark,
  readWorkItemSplitMarker,
  recordWorkItemSplitComplete,
} from '../../../work-items/split-migration.js';
import type { LegacyWatermark, WorkItemSplitReport } from '../../../work-items/split-migration.js';
import { AnnouncedLists } from '../../announced-lists.js';
import { ensureLegacyCollections } from '../../legacy-collections.js';
import { enterBoardEngineEra, FACTORY_BOARD_ENGINE_ERA_SCHEMA, readBoardEngineEra } from './board-engine-era.js';
import {
  BoardScopes,
  bumpBoardVersions,
  CARD_TABLES,
  QUEUE_TABLES,
  FACTORY_BOARD_VERSIONS_SCHEMA,
  readBoardVersion,
  trackBoardWrites,
} from './board-version.js';
import type { BoardScope } from './board-version.js';
import { Cards, splitCardRows } from './cards.js';
import { LEASE_TABLES, trackClaimableWrites } from './claimable-work.js';
import type { FactoryClaimableWorkScope } from './claimable-work.js';
import {
  LEGACY_REST_PHASE,
  LEGACY_REVIEW_BOARD,
  mayReadAsLegacyReview,
  LEGACY_TRIAGE_PHASE,
  LEGACY_WORK_BOARD,
  readReviewBoardInUse,
  releaseLegacyReviewCards,
} from './legacy-review.js';
import type { ReviewBoardInUse, ReviewBoardScope } from './legacy-review.js';
import type { WorkItemDbRecord, WorkItemSourceDbRecord } from './work-item-schema.js';
import {
  FACTORY_BOARD_ITEMS_SCHEMA,
  FACTORY_WORK_ITEMS_SCHEMA,
  FACTORY_WORK_ITEM_SOURCES_SCHEMA,
  FACTORY_WORK_ITEM_SPLIT_LOCKS_SCHEMA,
  FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA,
  FACTORY_BOARD_ITEM_TOMBSTONES_SCHEMA,
  WORK_ITEMS_SCHEMA,
} from './work-item-schema.js';

export type { FactoryClaimableWorkScope } from './claimable-work.js';

export type WorkItemStage = string;

/** Freeze `value` and everything reachable from it, so shared cache entries cannot be written to. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function factoryDecisionHash(decision: Record<string, unknown>): string {
  return createHash('sha256').update(stableJson(decision)).digest('hex');
}

function isWorkItemSource(value: unknown): value is WorkItemSource {
  return (
    value === 'github-issue' ||
    value === 'github-pr' ||
    value === 'linear-issue' ||
    value === 'jira-issue' ||
    value === 'incidentio-follow-up' ||
    value === 'github-dependabot-alert' ||
    value === 'github-security-advisory' ||
    value === 'vanta-vulnerability' ||
    value === 'detail-finding' ||
    value === 'platform-alert' ||
    value === 'manual'
  );
}

/** Dispatcher upsert idempotency token — server bookkeeping, dropped from the read wire. */
export const FACTORY_RULE_MATERIALIZATION_KEY = 'factoryRuleMaterializationKey';
export const FACTORY_PULL_REQUEST_RECONCILIATION_KEY = 'factoryPullRequestReconciliation';
/** Reason of the `stale` rejection a transition commit gets when the card's revision moved on. */
export const REVISION_CONFLICT_REASON = 'The work item changed before this transition committed.';

export interface WorkItemStageEntry {
  stage: WorkItemStage;
  enteredAt: string;
  exitedAt?: string;
  by: string;
  /**
   * Actor that closed this entry; absent on entries written before exit
   * stamping existed — treat as human.
   */
  exitedBy?: string;
}

/**
 * Whether an actor id marks a move an agent run performed: the binding id the
 * transition tool stamps (`agent:*`), or the rule that fires off a bound run's
 * tool result (see `factory/rules/processor.ts`).
 *
 * Deliberately narrower than "not a human": the poller stamps
 * `factory-rule-dispatcher` / `github:*` on every card it syncs from the
 * upstream repo, so counting those as machine work reports the repo's activity
 * as the Factory's and pins any such ratio near 100%.
 */
export function isAgentActor(by: string | undefined): boolean {
  if (by === undefined) return false;
  return by.startsWith('agent:') || by === 'factory-tool-result-rule';
}

export interface WorkItemSessionRef {
  sessionId: string;
  branch: string;
  threadId: string;
  startedBy: string;
}

export interface CommitFactoryRuleEvaluationInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string | null;
  ingress: { identity: string };
  /**
   * A second identity the evaluation takes in the same transaction, for an event more than one
   * ingress reads (a tool call on a thread two bindings share): whichever commits first records
   * it, and the other replays that result.
   */
  claim?: string;
  expectedRevision: number | null;
  actor: Record<string, unknown> | null;
  outcome: { status: 'accepted' | 'rejected'; code?: string; reason?: string };
  decisions: Record<string, unknown>[];
  causalChain: Array<{ ingressId: string; decisionType: string }>;
  now: Date;
  /** Consent-bearing actor behind the evaluation; their id pre-approves the skill runs it queues. */
  consentedBy?: string;
  /**
   * Card metadata written in the same transaction as the decisions, while the card is still at
   * `expectedRevision`: what the evaluation saw of its source, so a change is never queued without
   * being recorded, nor recorded over what a concurrent, newer evaluation saw. Otherwise `stale`.
   */
  cardMetadata?: { userId: string; metadata: Record<string, unknown> };
}

interface SyncCardInput {
  orgId: string;
  id: string;
  userId: string;
  patch: { title?: string; metadata?: Record<string, unknown> | null };
  expectedSourceRevision?: number;
  fillOnly?: boolean;
  /** The card's revision the patch was worked out against: a card that moved on is refused. */
  expectedRevision?: number;
}

/** Thrown inside a transaction to roll it back when the card is no longer at the revision a write expected. */
class CardRevisionMoved extends Error {}

export type CommitFactoryRuleEvaluationResult =
  | { status: 'committed'; result: Record<string, unknown> }
  | { status: 'replayed'; result: Record<string, unknown> }
  | { status: 'missing' }
  /** The work item's revision moved; nothing was persisted, so the caller may re-read and retry. */
  | { status: 'stale' };

export interface FactoryToolResultCursorRecord {
  bindingId: string;
  orgId: string;
  factoryProjectId: string;
  lastMessageCreatedAt: Date;
  updatedAt: Date;
}

/** `proposed` is parked awaiting approval; `dismissed` is human, `superseded` is automatic. */
export type FactoryDispatchStatus =
  | 'pending'
  | 'proposed'
  | 'dismissed'
  | 'superseded'
  | 'leased'
  | 'retry'
  | 'succeeded'
  | 'failed';

/** Written until a pause stopped counting as a failure; stored rows still read through them. */
const RETIRED_FACTORY_DISPATCH_FAILURE_CODES = ['plan_awaiting_approval', 'run_awaiting_input'] as const;

const STORED_FACTORY_DISPATCH_FAILURE_CODES = [
  ...FACTORY_DISPATCH_FAILURE_CODES,
  ...RETIRED_FACTORY_DISPATCH_FAILURE_CODES,
] as const;

export type StoredFactoryDispatchFailureCode = (typeof STORED_FACTORY_DISPATCH_FAILURE_CODES)[number];

function isStoredFactoryDispatchFailureCode(value: unknown): value is StoredFactoryDispatchFailureCode {
  return STORED_FACTORY_DISPATCH_FAILURE_CODES.some(code => code === value);
}

export interface FactoryDeferredDecisionPageInput {
  orgId: string;
  factoryProjectId: string;
  statuses?: FactoryDispatchStatus[];
  before?: { createdAt: Date; id: string };
  limit: number;
}

export interface FactoryDeferredDecisionPage {
  decisions: FactoryDeferredDecisionRecord[];
  hasMore: boolean;
}

export interface FactoryDecisionStatusPageInput {
  orgId: string;
  factoryProjectId: string;
  status: FactoryDispatchStatus;
  before?: { occurredAt: Date; id: string };
  limit: number;
}

export interface FactoryDeferredDecisionRecord {
  id: string;
  orgId: string;
  factoryProjectId: string;
  evaluationId: string;
  workItemId: string | null;
  idempotencyKey: string;
  causalChain: Array<{ ingressId: string; decisionType: string }>;
  actor: Record<string, unknown> | null;
  decision: Record<string, unknown>;
  status: FactoryDispatchStatus;
  attempts: number;
  deliveryGeneration: number;
  failureOccurrence: number;
  availableAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  lastError: string | null;
  failureCode: StoredFactoryDispatchFailureCode | null;
  /** When a human released this run; set once, so the gate never parks it again. */
  approvedAt: Date | null;
  /** Who released this run — the run is attributed to them, not the repo connector. */
  approvedBy: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type FactoryAttentionKind = 'automation-failed' | 'automation-proposed' | 'agent-waiting';
export type FactoryAttentionReceiptState = 'read' | 'archived';

export type FactoryAttentionReceiptAction = 'read' | 'archive' | 'restore';

export interface FactoryAttentionIdentity {
  kind: FactoryAttentionKind;
  sourceId: string;
  occurrence: number;
}

export interface FactoryAttentionReceiptRecord extends FactoryAttentionIdentity {
  id: string;
  orgId: string;
  factoryProjectId: string;
  userId: string;
  state: FactoryAttentionReceiptState;
  readAt: Date;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface SetAttentionReceiptInput {
  orgId: string;
  factoryProjectId: string;
  userId: string;
  identity: FactoryAttentionIdentity;
  action: FactoryAttentionReceiptAction;
  now: Date;
}

export function factoryDecisionAttentionIdentity(
  decisionId: string,
  failureOccurrence: number,
): FactoryAttentionIdentity {
  return { kind: 'automation-failed', sourceId: decisionId, occurrence: failureOccurrence };
}

export function factoryProposalAttentionIdentity(decisionId: string): FactoryAttentionIdentity {
  return { kind: 'automation-proposed', sourceId: decisionId, occurrence: 0 };
}

// A settled proposal is settled for everyone, so its receipts go for everyone.
function proposalReceiptFilter(orgId: string, factoryProjectId: string, decisionId: string) {
  const identity = factoryProposalAttentionIdentity(decisionId);
  return {
    org_id: orgId,
    factory_project_id: factoryProjectId,
    kind: identity.kind,
    source_id: identity.sourceId,
    occurrence: identity.occurrence,
  };
}

/** Dated by the park itself, so an answer and a new park never share a receipt. */
export function factoryAgentWaitingAttentionIdentity(sessionId: string, suspendedAt: number): FactoryAttentionIdentity {
  return { kind: 'agent-waiting', sourceId: sessionId, occurrence: suspendedAt };
}

export function factoryAttentionKey(factoryProjectId: string, identity: FactoryAttentionIdentity): string {
  return `factory:${factoryProjectId}:attention:${identity.kind}:${identity.sourceId}:${identity.occurrence}`;
}

export interface FactoryRunBindingSessionAddress {
  factoryProjectId: string;
  threadId: string;
  resourceId: string;
  sessionId: string;
}

export interface FactoryRunBindingAddress extends FactoryRunBindingSessionAddress {
  orgId: string;
}

export interface RevokeFactoryRunBindingInput {
  orgId: string;
  factoryProjectId: string;
  bindingId: string;
  revokedAt: Date;
}

export interface RevokeStaleFactoryRunBindingsInput {
  /** Active bindings created before this instant are revoked regardless of item state, unless `keep` exempts them. */
  olderThan: Date;
  now: Date;
  /** Exempts an over-age binding from the age test only; the item-state checks still apply. */
  keep?: (binding: FactoryRunBindingRecord) => Promise<boolean>;
  /** Called for each binding this sweep revoked. */
  onRevoked?: (binding: FactoryRunBindingRecord) => void;
}

export interface RevokeFactoryRunBindingsForWorkItemInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  revokedAt: Date;
}

export interface FactoryRunBindingRecord {
  id: string;
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  role: string;
  threadId: string;
  resourceId: string;
  sessionId: string;
  branch: string;
  status: 'active' | 'revoked';
  createdAt: Date;
  revokedAt: Date | null;
}

export interface FactoryPendingStartRecord {
  id: string;
  orgId: string;
  factoryProjectId: string;
  bindingId: string;
  kickoffKey: string;
  message: string | null;
  /** `running` is no longer written: hosts once kept a kickoff open there until they reported its run's end. */
  status: 'pending' | 'leased' | 'retry' | 'running' | 'sent' | 'failed';
  attempts: number;
  availableAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FactoryLeaseClaimInput {
  ownerId: string;
  now: Date;
  leaseExpiresAt: Date;
  limit: number;
}

export interface FactoryDeferredDecisionClaimInput extends FactoryLeaseClaimInput {
  /** Restrict the claim by decision payload and who caused it; rejected rows are never leased. */
  decisionFilter?: (decision: Record<string, unknown>, provenance: FactoryDecisionProvenance) => boolean;
}

/** Who caused a deferred decision: the rule actor, and the decisions it follows from. */
export interface FactoryDecisionProvenance {
  actor: Record<string, unknown> | null;
  causalChain: FactoryDeferredDecisionRecord['causalChain'];
}

export interface FactoryLeaseIdentity {
  id: string;
  orgId: string;
  factoryProjectId: string;
  ownerId: string;
}

export interface FactoryDispatchFailureInput extends FactoryLeaseIdentity {
  now: Date;
  availableAt: Date;
  lastError: string;
  failureCode: FactoryDispatchFailureCode;
  terminal: boolean;
  advanceDeliveryGeneration?: boolean;
}

/** What a move needs to know of the card's parent and children, read by the project's boards. */
export interface TransitionFamily {
  /** The move enters a terminal phase. */
  finishes: boolean;
  isFinished: (card: Card) => boolean;
  /** Where a card goes when a child finishes; undefined unless its phase waits on children. */
  resumeOnChild: (card: Card) => { board: string; from: string; stage: string } | undefined;
}

export interface CommitFactoryTransitionInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  expectedRevision: number;
  activeBindingId?: string;
  destinationStage: string;
  /** The board the card moves to with this transition, when a card-move rule sends it to another one. */
  destinationBoard?: string;
  actorId: string;
  ingress: { identity: string; transitionId: string };
  causalChain: Array<{ ingressId: string; decisionType: string }>;
  evaluation:
    | { outcome: 'accepted'; decisions: Record<string, unknown>[] }
    | { outcome: 'rejected'; code: string; reason: string };
  /** Arm or disarm autonomy in the same revision-checked update that commits the transition. */
  autonomy?: 'arm' | 'disarm';
  /** Consent-bearing actor behind the flip; their id pre-approves the runs this transition queues. */
  consentedBy?: string;
  /** Triage classification reported by an authenticated triage binding. */
  triageType?: FactoryTriageType;
  /** Record the person's acceptance of this item in the same revision-checked update; a no-op once set. */
  accept?: boolean;
  /** Card metadata to merge in the same revision-checked update, when the card changes phase. */
  metadata?: Record<string, unknown>;
  /** Resumes a parent waiting on its children in the same transaction as the move. */
  family?: TransitionFamily;
}

export type CommitFactoryTransitionResult =
  | { status: 'committed'; item: Card | null; result: Record<string, unknown> }
  | { status: 'replayed'; item: Card | null; result: Record<string, unknown> }
  | { status: 'missing' };

export class FactoryRunBindingSupersededError extends Error {
  constructor() {
    super('Factory run binding was superseded before preparation.');
  }
}

/** Thrown when a write scoped to a run binding lands after that binding was revoked or replaced. */
export class FactoryRunBindingRevokedError extends Error {
  constructor() {
    super('Factory run binding is no longer active.');
  }
}

export interface PrepareFactoryRunStartInput {
  orgId: string;
  userId: string;
  factoryProjectId: string;
  workItem: { id?: string; input: CreateWorkItemInput };
  role: string;
  /** Only recover this binding if it still owns the role when the transaction starts. */
  expectedBindingId?: string;
  session: WorkItemSessionInput;
  resourceId: string;
  kickoffKey: string;
  kickoffMessage: string | null;
}

export interface PrepareFactoryRunStartResult {
  item: Card;
  binding: FactoryRunBindingRecord;
  pendingStart: FactoryPendingStartRecord;
  replayed: boolean;
}

/** Session ref as accepted from clients — `startedBy` is stamped server-side. */
export interface WorkItemSessionInput {
  sessionId: string;
  branch: string;
  threadId: string;
}

export type WorkItemSessions = Record<string, WorkItemSessionRef>;

export interface Card extends BoardItemRow {
  workItem: ProviderWorkItemRow;
  externalSource: ExternalWorkItemSource | null;
  parentWorkItemId: string | null;
  title: string;
  /** What the card is about, in the words of whoever filed it; handed to agent runs at kickoff. */
  description: string | null;
}

/** Where a card sits, as {@link WorkItemsStorage.listPlacements} reads it. */
export interface CardPlacement extends Pick<BoardItemRow, 'id' | 'orgId' | 'factoryProjectId' | 'board' | 'stages'> {
  /** Stored on the retired Review board or in its stage, which {@link WorkItemsStorage.list} may read otherwise. */
  storedAsLegacy: boolean;
}

export interface BoardItemRow {
  workItemId: string;
  parentBoardItemId: string | null;
  id: string;
  orgId: string;
  factoryProjectId: string;
  board: string | null;
  stages: WorkItemStage[];
  stageHistory: WorkItemStageEntry[];
  sessions: WorkItemSessions;
  metadata: Record<string, unknown> | null;
  /** When the card last changed. A reader that keeps the board tells its copy of the card by it. */
  changedAt?: Date | null;
  /** Authoritative verdict written by the bound triage run. */
  triageType: FactoryTriageType | null;
  /**
   * When a person first committed this item to the Factory, by starting a run
   * on it or releasing one that was proposed. Boards whose phases don't start
   * on their own are asking to decide what the Factory picks up, not to approve each step of
   * work they already asked for, so runs on an armed item skip the gate.
   */
  autonomyArmedAt: Date | null;
  /**
   * When a person first moved this item out of Intake/Triage into working
   * stages. Non-bug items wait for that gesture; once it is recorded the
   * agents may advance the item through Planning and Execute on their own.
   */
  acceptedAt: Date | null;
  revision: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateWorkItemInput {
  board?: string;
  externalSource?: ExternalWorkItemSource | null;
  parentWorkItemId?: string | null;
  /** Refuses the parent when it already has this many other children. Agents get a limit; people and source syncs don't. */
  maxChildren?: number;
  title: string;
  description?: string | null;
  stages?: WorkItemStage[];
  sessions?: Record<string, WorkItemSessionInput>;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateWorkItemInput {
  board?: string;
  parentWorkItemId?: string | null;
  /** Refuses the parent when it already has this many other children. Agents get a limit; people and source syncs don't. */
  maxChildren?: number;
  title?: string;
  description?: string | null;
  stages?: WorkItemStage[];
  sessions?: Record<string, WorkItemSessionInput>;
  metadata?: Record<string, unknown> | null;
}

export interface WorkItemPriorState {
  stages: WorkItemStage[];
  sessionRoles: string[];
}

export interface UpsertWorkItemResult {
  item: Card;
  created: boolean;
  previous: WorkItemPriorState;
}

export const FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA: CollectionSchema = {
  name: 'factory_work_item_subscriptions',
  columns: {
    id: { type: 'uuid-pk' },
    org_id: { type: 'text' },
    factory_project_id: { type: 'text' },
    work_item_id: { type: 'text' },
    session_id: { type: 'text' },
    thread_id: { type: 'text' },
    resource_id: { type: 'text' },
    user_id: { type: 'text' },
    reason: { type: 'text' },
    created_at: { type: 'timestamp' },
  },
  uniqueIndexes: [
    { name: 'factory_work_item_subscriptions_item_session_unique', columns: ['work_item_id', 'session_id'] },
  ],
  indexes: [
    {
      name: 'factory_work_item_subscriptions_session_idx',
      columns: ['org_id', 'factory_project_id', 'session_id'],
    },
  ],
};

/** Why a session follows a work item: it filed it, moved it, started a role on it, or asked to. */
export type WorkItemSubscriptionReason = 'created' | 'moved' | 'started' | 'subscribed';

/** A session following a work item, so it hears what happens to it. */
export interface WorkItemSubscription {
  id: string;
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  sessionId: string;
  threadId: string;
  resourceId: string;
  userId: string;
  reason: WorkItemSubscriptionReason;
  createdAt: Date;
}

export interface SubscribeToWorkItemInput {
  orgId: string;
  factoryProjectId: string;
  workItemId: string;
  sessionId: string;
  threadId: string;
  resourceId: string;
  userId: string;
  reason: WorkItemSubscriptionReason;
}

interface WorkItemSubscriptionDbRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  factory_project_id: string;
  work_item_id: string;
  session_id: string;
  thread_id: string;
  resource_id: string;
  user_id: string;
  reason: WorkItemSubscriptionReason;
  created_at: Date;
}

function toWorkItemSubscription(row: WorkItemSubscriptionDbRow): WorkItemSubscription {
  return {
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    workItemId: row.work_item_id,
    sessionId: row.session_id,
    threadId: row.thread_id,
    resourceId: row.resource_id,
    userId: row.user_id,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export interface WorkItemDbRow extends Record<string, unknown> {
  work_item?: WorkItemDbRecord;
  work_item_sources?: WorkItemSourceDbRecord[];
  id: string;
  org_id: string;
  factory_project_id: string;
  board: string | null;
  external_source: ExternalWorkItemSource | null;
  source_key: string | null;
  claim_key: string | null;
  parent_work_item_id: string | null;
  title: string;
  description: string | null;
  stages: WorkItemStage[];
  stage_history: WorkItemStageEntry[];
  sessions: WorkItemSessions;
  metadata: Record<string, unknown> | null;
  triage_type: FactoryTriageType | null;
  autonomy_armed_at: Date | null;
  plans_preapproved_at: Date | null;
  accepted_at: Date | null;
  revision: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  changed_at?: Date | null;
}

/**
 * The one shape a platform id takes in a lookup key, for cards and for the
 * comments mirrored off them alike: whoever writes a second builder reopens the
 * cross-workspace collision the `workspaceId` is here to close.
 */
export function externalSourceKey(source: ExternalWorkItemSource | null | undefined): string | null {
  if (!source) return null;
  const workspace = source.workspaceId ? `${source.workspaceId}:` : '';
  return `${source.integrationId}:${source.type}:${workspace}${source.externalId}`;
}

function toSource(source: WorkItemSourceDbRecord): WorkItemSourceRow {
  return {
    id: source.id,
    workItemId: source.work_item_id,
    provider: source.provider,
    integrationId: source.integration_id,
    sourceType: source.source_type,
    workspaceId: source.workspace_id,
    externalId: source.external_id,
    sourceKey: source.source_key,
    key: source.key,
    url: source.url,
    state: source.state,
    labels: source.labels,
    author: source.author,
    metadata: source.metadata,
    revision: source.revision,
    syncedAt: source.synced_at,
    createdAt: source.created_at,
    updatedAt: source.updated_at,
  };
}

function toWorkItem(row: WorkItemDbRow): Card {
  const fallback = row.work_item ? null : splitCardRows(row, { workItemId: row.id });
  const work = row.work_item ?? fallback!.workItem;
  const sources = (row.work_item_sources ?? (fallback?.source ? [fallback.source] : [])).map(toSource);
  // Sources read origin first; a card with no origin (`external_source` null) has no primary one.
  const source = row.external_source ? primarySource({ workItem: { sources } }) : null;
  return {
    workItem: {
      sources,
      id: work.id,
      orgId: work.org_id,
      factoryProjectId: work.factory_project_id,
      provider: source?.provider ?? 'factory',
      externalId: source?.externalId ?? row.id,
      key: source?.key ?? null,
      url: source?.url ?? null,
      title: work.title,
      state: source?.state ?? null,
      labels: source?.labels ?? [],
      author: source?.author ?? null,
      parentWorkItemId: work.parent_work_item_id,
      metadata: source?.metadata ?? null,
      revision: work.revision,
      syncedAt: source?.syncedAt ?? null,
      createdAt: work.created_at,
      updatedAt: work.updated_at,
    },
    workItemId: work.id,
    parentBoardItemId: row.parent_work_item_id,
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    board: row.board ?? null,
    externalSource: row.external_source,
    parentWorkItemId: row.parent_work_item_id,
    title: row.title,
    description: row.description ?? null,
    stages: row.stages,
    stageHistory: row.stage_history,
    sessions: row.sessions,
    metadata: splitCardMetadata(row.metadata, workItemProviderAdapter(row.external_source).providerMetadataKeys).board,
    triageType: row.triage_type ?? null,
    autonomyArmedAt: row.autonomy_armed_at ?? null,
    acceptedAt: row.accepted_at ?? null,
    revision: row.revision,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    changedAt: row.changed_at ?? null,
  };
}

const toRow = toWorkItem;

function patchColumns(changes: Partial<Card>): Partial<WorkItemDbRow> {
  return {
    ...(changes.board !== undefined ? { board: changes.board } : {}),
    ...(changes.parentWorkItemId !== undefined ? { parent_work_item_id: changes.parentWorkItemId } : {}),
    ...(changes.title !== undefined ? { title: changes.title } : {}),
    ...(changes.description !== undefined ? { description: changes.description } : {}),
    ...(changes.stages !== undefined ? { stages: changes.stages } : {}),
    ...(changes.stageHistory !== undefined ? { stage_history: changes.stageHistory } : {}),
    ...(changes.sessions !== undefined ? { sessions: changes.sessions } : {}),
    ...(changes.metadata !== undefined ? { metadata: changes.metadata } : {}),
    ...(changes.triageType !== undefined ? { triage_type: changes.triageType } : {}),
    ...(changes.autonomyArmedAt !== undefined ? { autonomy_armed_at: changes.autonomyArmedAt } : {}),
    ...(changes.acceptedAt !== undefined ? { accepted_at: changes.acceptedAt } : {}),
    ...(changes.revision !== undefined ? { revision: changes.revision } : {}),
    ...(changes.updatedAt !== undefined ? { updated_at: changes.updatedAt } : {}),
  };
}

function emptyPrior(): WorkItemPriorState {
  return { stages: [], sessionRoles: [] };
}

function priorState(row: WorkItemDbRow): WorkItemPriorState {
  return { stages: row.stages, sessionRoles: Object.keys(row.sessions) };
}

export class WorkItemSplitModeError extends Error {}

const OPEN_PASS_PAGE_SIZE = 500;

function logSplit(line: string): void {
  console.info(`[factory] ${line}`);
}

function sameWatermark(a: LegacyWatermark | null, b: LegacyWatermark): boolean {
  return a !== null && a.id === b.id && new Date(a.updatedAt).getTime() === new Date(b.updatedAt).getTime();
}

export class WorkItemRelationError extends Error {
  readonly code = 'invalid_work_item_relation';
}

export class WorkItemUpdateConflictError extends Error {
  readonly code = 'work_item_update_conflict';

  constructor(readonly reason: 'board' | 'revision') {
    super(`Work item ${reason} precondition failed`);
  }
}

/** The source a caller tried to attach already belongs to another work item in the project. */
export class WorkItemSourceConflictError extends Error {
  readonly code = 'work_item_source_conflict';

  constructor(readonly ownerWorkItemId: string) {
    super(`The source already belongs to work item ${ownerWorkItemId}.`);
  }
}

export function validateParentRelation(
  projectItems: Card[],
  itemId: string | undefined,
  parentWorkItemId: string | null,
  maxChildren = Infinity,
): void {
  if (parentWorkItemId === null) return;
  const byId = new Map(projectItems.map(item => [item.id, item]));
  const parent = byId.get(parentWorkItemId);
  if (!parent) throw new WorkItemRelationError('Related work item not found in this project.');
  if (itemId === parentWorkItemId) throw new WorkItemRelationError('A work item cannot relate to itself.');
  const siblings = projectItems.filter(item => item.parentWorkItemId === parentWorkItemId && item.id !== itemId);
  if (siblings.length >= maxChildren) {
    throw new WorkItemRelationError(
      `This parent already has ${siblings.length} child items, and agents can add at most ${maxChildren}.`,
    );
  }

  const visited = new Set<string>();
  let cursor: Card | undefined = parent;
  while (cursor?.parentWorkItemId) {
    if (cursor.parentWorkItemId === itemId) {
      throw new WorkItemRelationError('This relationship would create a cycle.');
    }
    if (visited.has(cursor.id)) throw new WorkItemRelationError('The related work item chain contains a cycle.');
    visited.add(cursor.id);
    cursor = byId.get(cursor.parentWorkItemId);
  }
}

/**
 * Diff `oldStages` → `newStages` and return the updated history: exited stages
 * get `exitedAt` + `exitedBy` stamped on their open entry, entered stages get
 * a new entry.
 */
export function applyStageTransition(
  history: WorkItemStageEntry[],
  oldStages: WorkItemStage[],
  newStages: WorkItemStage[],
  by: string,
  now: Date,
): WorkItemStageEntry[] {
  const timestamp = now.toISOString();
  const next = history.map(entry => ({ ...entry }));
  for (const stage of oldStages) {
    if (newStages.includes(stage)) continue;
    for (let i = next.length - 1; i >= 0; i--) {
      const entry = next[i]!;
      if (entry.stage === stage && entry.exitedAt === undefined) {
        entry.exitedAt = timestamp;
        entry.exitedBy = by;
        break;
      }
    }
  }
  for (const stage of newStages) {
    if (!oldStages.includes(stage)) next.push({ stage, enteredAt: timestamp, by });
  }
  return next;
}

export function stampSessions(sessions: Record<string, WorkItemSessionInput>, by: string): WorkItemSessions {
  return Object.fromEntries(Object.entries(sessions).map(([role, session]) => [role, { ...session, startedBy: by }]));
}

function applyUpdate({
  current,
  userId,
  input,
  now = new Date(),
}: {
  current: WorkItemDbRow;
  userId: string;
  input: UpdateWorkItemInput;
  now?: Date;
}): Partial<WorkItemDbRow> {
  const metadata = input.metadata ? { ...input.metadata } : input.metadata;
  const reconciliation = current.metadata?.[FACTORY_PULL_REQUEST_RECONCILIATION_KEY];
  // Clearing an absent reconciliation marker must not invalidate pending rules.
  if (
    metadata?.[FACTORY_PULL_REQUEST_RECONCILIATION_KEY] === null &&
    reconciliation !== 'merged' &&
    reconciliation !== 'closed' &&
    reconciliation !== null
  ) {
    delete metadata[FACTORY_PULL_REQUEST_RECONCILIATION_KEY];
  }
  return {
    ...(input.board !== undefined ? { board: input.board } : {}),
    ...(input.parentWorkItemId !== undefined ? { parent_work_item_id: input.parentWorkItemId } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.stages !== undefined
      ? {
          stages: input.stages,
          stage_history: applyStageTransition(current.stage_history, current.stages, input.stages, userId, now),
        }
      : {}),
    ...(input.sessions !== undefined
      ? { sessions: { ...current.sessions, ...stampSessions(input.sessions, userId) } }
      : {}),
    ...(metadata !== undefined
      ? { metadata: metadata === null ? null : { ...(current.metadata ?? {}), ...metadata } }
      : {}),
    revision: current.revision + 1,
    updated_at: now,
  };
}
/** Stage-history actor for the one-time move of cards held for triage acceptance. */
export const HELD_CARD_SWEEP_ACTOR = 'factory-held-card-sweep';
const ATTENTION_RECEIPT_QUERY_BATCH_SIZE = 200;
const ATTENTION_RECEIPT_WRITE_BATCH_SIZE = 25;

const projectRelationLocks = new Map<string, Promise<unknown>>();

function withInProcessProjectLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = projectRelationLocks.get(key) ?? Promise.resolve();
  const result = previous.then(fn, fn);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  projectRelationLocks.set(key, tail);
  void tail.then(() => {
    if (projectRelationLocks.get(key) === tail) projectRelationLocks.delete(key);
  });
  return result;
}

/** Source key a decision materializes, used to purge governance rows when the item is deleted. */
function decisionSourceKey(decision: unknown): string | null {
  if (typeof decision !== 'object' || decision === null) return null;
  const record = decision as Record<string, unknown>;
  if (record.type !== 'upsertLinkedWorkItem' || typeof record.sourceKey !== 'string') return null;
  return record.sourceKey;
}

function decisionRowPayload(decision: unknown): Record<string, unknown> {
  const parsed = typeof decision === 'string' ? safeJsonParse(decision) : decision;
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

function jsonRowValue<T>(value: unknown, is: (parsed: unknown) => parsed is T): T | undefined {
  const parsed = typeof value === 'string' ? safeJsonParse(value) : value;
  return is(parsed) ? parsed : undefined;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

const FACTORY_GOVERNANCE_SCHEMAS: CollectionSchema[] = [
  {
    name: 'factory_rule_ingress',
    columns: {
      id: { type: 'uuid-pk' },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      identity: { type: 'text' },
      result: { type: 'json' },
      created_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      { name: 'factory_rule_ingress_tenant_identity_unique', columns: ['org_id', 'factory_project_id', 'identity'] },
    ],
  },
  {
    name: 'factory_rule_evaluations',
    columns: {
      id: { type: 'uuid-pk' },
      ingress_id: { type: 'text' },
      created_at: { type: 'timestamp' },
    },
    indexes: [{ name: 'factory_rule_evaluations_ingress_idx', columns: ['ingress_id'] }],
  },
  {
    name: 'factory_deferred_decisions',
    columns: {
      id: { type: 'uuid-pk' },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      evaluation_id: { type: 'text' },
      work_item_id: { type: 'text', nullable: true },
      source_key: { type: 'text', nullable: true },
      idempotency_key: { type: 'text' },
      causal_chain: { type: 'json' },
      actor: { type: 'json', nullable: true },
      decision: { type: 'json' },
      status: { type: 'text' },
      attempts: { type: 'integer' },
      delivery_generation: { type: 'integer', default: 0 },
      failure_occurrence: { type: 'integer', default: 0 },
      available_at: { type: 'timestamp' },
      lease_owner: { type: 'text', nullable: true },
      lease_expires_at: { type: 'timestamp', nullable: true },
      last_error: { type: 'text', nullable: true },
      failure_code: { type: 'text', nullable: true },
      approved_at: { type: 'timestamp', nullable: true },
      approved_by: { type: 'text', nullable: true },
      completed_at: { type: 'timestamp', nullable: true },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'factory_deferred_decisions_tenant_key_unique',
        columns: ['org_id', 'factory_project_id', 'idempotency_key'],
      },
    ],
    indexes: [
      { name: 'factory_deferred_decisions_claim_idx', columns: ['status', 'created_at'] },
      {
        name: 'factory_deferred_decisions_tenant_status_created_idx',
        columns: ['org_id', 'factory_project_id', 'status', 'created_at', 'id'],
      },
      {
        name: 'factory_deferred_decisions_tenant_status_failed_idx',
        columns: ['org_id', 'factory_project_id', 'status', 'updated_at', 'id'],
      },
      {
        name: 'factory_deferred_decisions_tenant_evaluation_idx',
        columns: ['org_id', 'factory_project_id', 'evaluation_id'],
      },
      // One card's decisions: the update fold, overtaken status events and the intake tester.
      {
        name: 'factory_deferred_decisions_tenant_work_item_idx',
        columns: ['org_id', 'factory_project_id', 'work_item_id', 'created_at'],
      },
    ],
  },
  {
    name: 'factory_attention_receipts',
    columns: {
      id: { type: 'uuid-pk' },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      user_id: { type: 'text' },
      kind: { type: 'text' },
      source_id: { type: 'text' },
      // A park's occurrence is its epoch-ms stamp, past what INTEGER holds.
      occurrence: { type: 'bigint' },
      state: { type: 'text' },
      read_at: { type: 'timestamp' },
      archived_at: { type: 'timestamp', nullable: true },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'factory_attention_receipts_user_source_unique',
        columns: ['org_id', 'factory_project_id', 'user_id', 'kind', 'source_id', 'occurrence'],
      },
    ],
    indexes: [
      {
        name: 'factory_attention_receipts_user_state_idx',
        columns: ['org_id', 'factory_project_id', 'user_id', 'state'],
      },
      {
        name: 'factory_attention_receipts_source_idx',
        columns: ['org_id', 'factory_project_id', 'kind', 'source_id', 'occurrence'],
      },
    ],
  },
  {
    name: 'factory_run_bindings',
    columns: {
      id: { type: 'uuid-pk' },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      work_item_id: { type: 'text' },
      role: { type: 'text' },
      thread_id: { type: 'text' },
      resource_id: { type: 'text' },
      session_id: { type: 'text' },
      branch: { type: 'text' },
      status: { type: 'text' },
      created_at: { type: 'timestamp' },
      revoked_at: { type: 'timestamp', nullable: true },
      stop_requested_at: { type: 'timestamp', nullable: true },
    },
    indexes: [
      // Exact-address lookups run on every processor message; status filter is
      // applied on top of the address columns.
      {
        name: 'factory_run_bindings_session_idx',
        columns: ['factory_project_id', 'thread_id', 'resource_id', 'session_id'],
      },
      {
        name: 'factory_run_bindings_org_thread_idx',
        columns: ['org_id', 'thread_id', 'resource_id', 'session_id'],
      },
      // Prompt-time checkout trust reads a session's whole binding history, on any thread.
      { name: 'factory_run_bindings_org_session_idx', columns: ['org_id', 'session_id'] },
      // Restart reconciler enumerates active bindings across all tenants.
      { name: 'factory_run_bindings_status_idx', columns: ['status'] },
      // The run queue reads a project's active bindings on every request.
      { name: 'factory_run_bindings_project_status_idx', columns: ['org_id', 'factory_project_id', 'status'] },
    ],
  },
  {
    name: 'factory_tool_result_cursors',
    columns: {
      binding_id: { type: 'text', primaryKey: true },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      last_message_created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
  },
  {
    name: 'factory_pending_starts',
    columns: {
      id: { type: 'uuid-pk' },
      org_id: { type: 'text' },
      factory_project_id: { type: 'text' },
      binding_id: { type: 'text' },
      kickoff_key: { type: 'text' },
      message: { type: 'text', nullable: true },
      status: { type: 'text' },
      attempts: { type: 'integer' },
      available_at: { type: 'timestamp' },
      lease_owner: { type: 'text', nullable: true },
      lease_expires_at: { type: 'timestamp', nullable: true },
      created_at: { type: 'timestamp' },
      updated_at: { type: 'timestamp' },
    },
    uniqueIndexes: [
      {
        name: 'factory_pending_starts_tenant_kickoff_unique',
        columns: ['org_id', 'factory_project_id', 'kickoff_key'],
      },
    ],
    indexes: [
      { name: 'factory_pending_starts_claim_idx', columns: ['status', 'created_at'] },
      // The run queue reads the kickoffs of active bindings only, never a project's settled history.
      { name: 'factory_pending_starts_binding_idx', columns: ['org_id', 'factory_project_id', 'binding_id'] },
    ],
  },
];

interface GovernanceDbRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  factory_project_id: string;
  created_at: Date;
  [key: string]: unknown;
}

function toBinding(row: GovernanceDbRow): FactoryRunBindingRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    workItemId: String(row.work_item_id),
    role: String(row.role),
    threadId: String(row.thread_id),
    resourceId: String(row.resource_id),
    sessionId: String(row.session_id),
    branch: String(row.branch),
    status: row.status as FactoryRunBindingRecord['status'],
    createdAt: row.created_at,
    revokedAt: (row.revoked_at as Date | null) ?? null,
  };
}
function toDeferredDecision(row: GovernanceDbRow): FactoryDeferredDecisionRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    evaluationId: String(row.evaluation_id),
    workItemId: row.work_item_id === null || row.work_item_id === undefined ? null : String(row.work_item_id),
    idempotencyKey: String(row.idempotency_key),
    causalChain: (row.causal_chain as FactoryDeferredDecisionRecord['causalChain']) ?? [],
    actor: (row.actor as Record<string, unknown> | null) ?? null,
    decision: row.decision as Record<string, unknown>,
    status: row.status as FactoryDispatchStatus,
    attempts: Number(row.attempts),
    deliveryGeneration: Number(row.delivery_generation ?? 0),
    failureOccurrence: Number(row.failure_occurrence ?? 0),
    availableAt: row.available_at as Date,
    leaseOwner: (row.lease_owner as string | null) ?? null,
    leaseExpiresAt: (row.lease_expires_at as Date | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    failureCode: isStoredFactoryDispatchFailureCode(row.failure_code) ? row.failure_code : null,
    approvedAt: (row.approved_at as Date | null) ?? null,
    approvedBy: (row.approved_by as string | null) ?? null,
    completedAt: (row.completed_at as Date | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at as Date,
  };
}
function attentionReceiptKind(value: unknown): FactoryAttentionKind {
  if (value === 'automation-failed' || value === 'automation-proposed' || value === 'agent-waiting') {
    return value;
  }
  throw new Error(`Unsupported attention receipt kind '${String(value)}'.`);
}

function attentionReceiptState(value: unknown): FactoryAttentionReceiptState {
  if (value === 'read' || value === 'archived') return value;
  throw new Error(`Unsupported attention receipt state '${String(value)}'.`);
}

function toAttentionReceipt(row: GovernanceDbRow): FactoryAttentionReceiptRecord {
  if (typeof row.source_id !== 'string' || !row.source_id) {
    throw new Error('Attention receipt source_id must be a non-empty string.');
  }
  const occurrence = Number(row.occurrence);
  if (!Number.isSafeInteger(occurrence) || occurrence < 0) {
    throw new Error('Attention receipt occurrence must be a non-negative safe integer.');
  }
  if (!(row.read_at instanceof Date)) throw new Error('Attention receipt read_at must be a timestamp.');
  const archivedAt = row.archived_at;
  if (archivedAt !== null && archivedAt !== undefined && !(archivedAt instanceof Date)) {
    throw new Error('Attention receipt archived_at must be a timestamp or null.');
  }
  if (!(row.created_at instanceof Date)) throw new Error('Attention receipt created_at must be a timestamp.');
  if (!(row.updated_at instanceof Date)) throw new Error('Attention receipt updated_at must be a timestamp.');
  return {
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    userId: String(row.user_id),
    kind: attentionReceiptKind(row.kind),
    sourceId: row.source_id,
    occurrence,
    state: attentionReceiptState(row.state),
    readAt: row.read_at,
    archivedAt: archivedAt ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function toPendingStart(row: GovernanceDbRow): FactoryPendingStartRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    factoryProjectId: String(row.factory_project_id),
    bindingId: String(row.binding_id),
    kickoffKey: String(row.kickoff_key),
    message: (row.message as string | null) ?? null,
    status: row.status as FactoryPendingStartRecord['status'],
    attempts: Number(row.attempts),
    availableAt: row.available_at as Date,
    leaseOwner: (row.lease_owner as string | null) ?? null,
    leaseExpiresAt: (row.lease_expires_at as Date | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at as Date,
  };
}

/** The project whose board a committed card or decision write just changed. */
export type FactoryBoardScope = Required<BoardScope>;

/** A safety net, not the invalidation path: bounds how long a missed version bump or a stuck read can last. */
const LIST_CACHE_TTL_MS = 60_000;
const LIST_CACHE_MAX_PROJECTS = 100;
const LIST_DELTA_CLOCK_SKEW_MS = 5_000;

type WorkItemSourceSyncPatch = Partial<
  Pick<WorkItemSourceRow, 'state' | 'labels' | 'author' | 'url' | 'key' | 'metadata'>
>;

export class WorkItemsStorage extends FactoryStorageDomain {
  /** Last full card list per project, valid while the project's board version is unchanged. */
  /** `takenAt` is the last full read; `readFrom` when the latest read, full or delta, began. */
  readonly #listCache = new Map<string, { version: string; takenAt: number; readFrom: number; items: Card[] }>();
  // Joined only at the same board version: a poll after a write must not join a read begun before it.
  readonly #listInFlight = new Map<string, { version: string; startedAt: number; items: Promise<Card[]> }>();
  readonly projectSubscriptions = new AnnouncedLists<WorkItemSubscription>();
  #boardChanged: (scope: FactoryBoardScope) => void = () => {};
  readonly #claimableWorkListeners = new Set<(scope: FactoryClaimableWorkScope) => void>();
  // Storage does not know boards: no card counts as finished until the host wires the predicate.
  #isTerminal: (item: Card) => boolean = () => false;

  #legacyMode = false;
  /**
   * Legacy cards this replica may still have to copy. While pending, lookups by id or source
   * copy a missed card on demand; `since` limits the passes to rows written after the last
   * finished pass.
   */
  #split: { pending: boolean; since: LegacyWatermark | null } = { pending: false, since: null };

  get legacyMode(): boolean {
    return this.#legacyMode;
  }

  get legacyBackfillPending(): boolean {
    return this.#split.pending;
  }

  /** Projects found not to use the Review board; once redundant it stays so, with no card left to reopen on it. */
  readonly #reviewRedundant = new Set<string>();

  #ownReviewBoard: ReviewBoardInUse | undefined;

  /**
   * Tells cards apart from the retired Review board's: where `owned` answers true the project has
   * a board of its own under `review`, and the cards stored on it are that board's.
   */
  useOwnReviewBoard(owned: ReviewBoardInUse): void {
    this.#ownReviewBoard = owned;
  }

  /** {@link reviewBoardInUse} through `ops`, so a caller inside a transaction reads within it. */
  readonly #reviewInUse: ReviewBoardInUse = async (ops, scope) => {
    // Asked every time: a project can make or delete a board of its own under `review` at any moment.
    if (await this.#ownReviewBoard?.(ops, scope)) return true;
    const key = `${scope.orgId}\0${scope.factoryProjectId}`;
    if (this.#reviewRedundant.has(key)) return false;
    const inUse = await readReviewBoardInUse(ops, scope, {
      split: !this.#legacyMode,
      // Legacy cards not copied yet still count.
      legacy: this.#legacyMode || this.#split.pending,
    });
    if (!inUse) this.#reviewRedundant.add(key);
    return inUse;
  };

  /**
   * Whether cards stored on `review` stay there: the project has a board of its own under that
   * key, or still uses the retired Review board (it holds a card stored on Review that isn't Done
   * or Canceled) and keeps it. In any other project Review is redundant and its cards read as Work.
   */
  reviewBoardInUse(scope: ReviewBoardScope): Promise<boolean> {
    return this.#reviewInUse(this.#db, scope);
  }

  /**
   * Leaves `review` to a board about to take it: stores the Work placement of the cards the
   * retired Review board left there, through `ops`, so it happens in the board write's
   * transaction. See {@link releaseLegacyReviewCards} for `open`.
   */
  async releaseReviewCards(
    ops: FactoryStorageOps,
    scope: ReviewBoardScope,
    { open }: { open: 'refuse' | 'move' },
  ): Promise<void> {
    const rewritten = await releaseLegacyReviewCards(
      ops,
      scope,
      // Legacy cards not copied yet still count.
      { split: !this.#legacyMode, legacy: this.#legacyMode || this.#split.pending },
      open,
    );
    // An open card that moved was listed on Review until now.
    if (rewritten > 0) await bumpBoardVersions(ops, [scope]);
  }

  constructor() {
    super('work-items');
  }

  /**
   * Wired once at boot. Fires after a committed write changes what a board shows of a card
   * or a deferred decision, so open boards refetch instead of polling.
   */
  onBoardChanged(listener: (scope: FactoryBoardScope) => void): void {
    this.#boardChanged = listener;
  }

  /**
   * Fires after any committed write leaves a pending start or deferred decision
   * `pending` or `retry`, so an idle dispatcher can wake instead of polling.
   * Listeners run after the write has committed, so a listener that throws is
   * logged and skipped rather than failing the write or the other listeners.
   * Returns a function that removes the listener.
   */
  onClaimableWork(listener: (scope: FactoryClaimableWorkScope) => void): () => void {
    this.#claimableWorkListeners.add(listener);
    return () => this.#claimableWorkListeners.delete(listener);
  }

  #claimableWork(scope: FactoryClaimableWorkScope): void {
    for (const listener of this.#claimableWorkListeners) {
      try {
        listener(scope);
      } catch (error) {
        console.error('[factory] claimable-work listener failed', error instanceof Error ? error.message : error);
      }
    }
  }

  /**
   * When the next pending start or deferred decision becomes claimable: the earliest
   * `available_at` of a queued row, or `lease_expires_at` of a leased one (a crashed
   * dispatcher's lease is reclaimed once it lapses). `null` when nothing is queued or leased.
   * May be in the past when work is already due.
   */
  async nextClaimableAt(): Promise<Date | null> {
    const earliest = async (table: string, status: string | { in: string[] }, column: string) => {
      const [row] = await this.#db.findMany<GovernanceDbRow>(
        table,
        { status },
        { orderBy: [[column, 'asc']], limit: 1 },
      );
      const value = row?.[column];
      return value ? new Date(value as Date | string).getTime() : undefined;
    };
    const times = await Promise.all(
      LEASE_TABLES.flatMap(table => [
        earliest(table, { in: ['pending', 'retry'] }, 'available_at'),
        earliest(table, 'leased', 'lease_expires_at'),
      ]),
    );
    const due = times.filter((time): time is number => time !== undefined);
    return due.length ? new Date(Math.min(...due)) : null;
  }

  /** Tells the stale-binding sweep which cards sit in a phase their installed board declares terminal. */
  useTerminalPhasePredicate(isTerminal: (item: Card) => boolean): void {
    this.#isTerminal = isTerminal;
  }

  async init(): Promise<void> {
    this.#legacyMode = process.env.MASTRA_FACTORY_WORK_ITEM_SPLIT === 'dry-run';
    // Pre-split cards and the split's progress marker exist only on databases an earlier release
    // wrote cards to; dry-run mode serves from the pre-split table, so it always needs it.
    const legacySchemas = [WORK_ITEMS_SCHEMA, FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA];
    let hasLegacyCards = true;
    if (this.#legacyMode) await this.ensureCollections(legacySchemas);
    else hasLegacyCards = await ensureLegacyCollections(this.storage, legacySchemas);
    await this.ensureCollections([
      FACTORY_WORK_ITEMS_SCHEMA,
      FACTORY_WORK_ITEM_SOURCES_SCHEMA,
      FACTORY_WORK_ITEM_SPLIT_LOCKS_SCHEMA,
      FACTORY_BOARD_ITEMS_SCHEMA,
      FACTORY_BOARD_ITEM_TOMBSTONES_SCHEMA,
      FACTORY_BOARD_VERSIONS_SCHEMA,
      ...FACTORY_GOVERNANCE_SCHEMAS,
      FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA,
      FACTORY_BOARD_ENGINE_ERA_SCHEMA,
    ]);
    if (this.#legacyMode && (await super.ops.findOne(FACTORY_BOARD_ITEMS_SCHEMA.name, {}))) {
      throw new WorkItemSplitModeError(
        'MASTRA_FACTORY_WORK_ITEM_SPLIT=dry-run cannot serve a database with migrated board items.',
      );
    }
    if (this.#legacyMode) {
      this.#split = { pending: false, since: null };
      await migrateWorkItemSplit(this.storage, { dryRun: true, ops: super.ops, log: logSplit });
      return;
    }
    if (!hasLegacyCards) {
      this.#split = { pending: false, since: null };
      return;
    }
    const [marker, newest] = await Promise.all([readWorkItemSplitMarker(super.ops), readLegacyWatermark(super.ops)]);
    const finished = !newest || (marker !== null && sameWatermark(marker.watermark, newest));
    // The factory copies open cards once boards load, and the rest in the background.
    this.#split = { pending: !finished, since: marker?.watermark ?? null };
  }

  /**
   * Copy the legacy cards `isTerminal` rejects, before Factory serves. Terminal cards are left
   * to `backfillLegacyCards`. A no-op once the split finished.
   */
  async migrateOpenLegacyCards(
    isTerminal: (card: Card) => boolean | Promise<boolean>,
  ): Promise<WorkItemSplitReport | null> {
    if (this.#legacyMode || !this.#split.pending) return null;
    return migrateWorkItemSplit(this.storage, {
      ops: super.ops,
      since: this.#split.since,
      // Mostly unchanged rows on a re-boot: larger pages mean fewer round trips.
      pageSize: OPEN_PASS_PAGE_SIZE,
      include: async row => !(await isTerminal(toWorkItem(row))),
      label: 'boot pass',
      log: logSplit,
    });
  }

  /**
   * Copy every remaining legacy card, then record the newest legacy row seen before the pass
   * began, so later boots skip rows up to it. Skipped cards are logged and count as done: they
   * conflict with newer split state and a rescan would only skip them again.
   */
  async backfillLegacyCards({ signal }: { signal?: AbortSignal } = {}): Promise<WorkItemSplitReport | null> {
    if (this.#legacyMode || !this.#split.pending) return null;
    // Captured first: a legacy write during the pass sorts after it and is rescanned next boot.
    const watermark = await readLegacyWatermark(super.ops);
    const report = await migrateWorkItemSplit(this.storage, {
      ops: super.ops,
      since: this.#split.since,
      signal,
      label: 'background pass',
      log: logSplit,
    });
    if (!report.aborted) {
      await recordWorkItemSplitComplete(super.ops, watermark);
      this.#split = { pending: false, since: watermark };
    }
    return report;
  }

  /**
   * Copy the legacy cards filed for these external records, so a lookup that matches on `list()`
   * finds them. A no-op once the split finished.
   */
  async copyLegacyCards({
    orgId,
    factoryProjectId,
    sources,
  }: {
    orgId: string;
    factoryProjectId: string;
    sources: readonly ExternalWorkItemSource[];
  }): Promise<void> {
    if (this.#legacyMode || !this.#split.pending || !sources.length) return;
    const sourceKeys = new Set(sources.map(source => externalSourceKey(source)!));
    await this.#cards(this.#db, { transaction: false }).findMany({
      org_id: orgId,
      factory_project_id: factoryProjectId,
      source_key: { in: [...sourceKeys] },
    });
  }

  /**
   * Card row access. While legacy cards remain uncopied, a lookup that misses copies the card:
   * inside the caller's transaction when `ops` is one (a nested transaction would deadlock
   * LibSQL), else in a transaction of its own.
   */
  #cards(ops: FactoryStorageOps, { transaction }: { transaction: boolean }): Cards {
    if (this.#legacyMode || !this.#split.pending) return new Cards(ops, this.#legacyMode, undefined, this.#reviewInUse);
    return new Cards(
      ops,
      false,
      {
        copy: async rows => {
          if (transaction) {
            await copyLegacyRows(ops, rows);
            return;
          }
          try {
            await this.#withTransaction(tx => copyLegacyRows(tx, rows));
          } catch (error) {
            // A concurrent first copy won (its retry lost again); the re-read finds its rows.
            if (!(error instanceof UniqueViolationError)) throw error;
          }
        },
      },
      this.#reviewInUse,
    );
  }

  /** Validation reads the split tables only, so a parent still in legacy is copied first. */
  async #copyLegacyParent(ops: FactoryStorageOps, orgId: string, parentId: string | null | undefined) {
    if (parentId && this.#split.pending)
      await this.#cards(ops, { transaction: true }).findOne({ org_id: orgId, id: parentId });
  }

  /** Refresh source evidence without changing work identity or board concurrency tokens. */
  async syncWorkItemSource(params: {
    orgId: string;
    factoryProjectId: string;
    provider: string;
    externalId: string;
    patch: WorkItemSourceSyncPatch | ((current: WorkItemSourceDbRecord) => WorkItemSourceSyncPatch | null);
    expectedRevision?: number;
  }): Promise<void> {
    await this.#withTransaction(async ops => {
      await this.#syncWorkItemSource(ops, params);
    });
  }

  async #syncWorkItemSource(
    ops: FactoryStorageOps,
    {
      orgId,
      factoryProjectId,
      provider,
      externalId,
      patch,
      expectedRevision,
    }: Parameters<WorkItemsStorage['syncWorkItemSource']>[0],
  ): Promise<Date | undefined> {
    const where = { org_id: orgId, factory_project_id: factoryProjectId, provider, external_id: externalId };
    const source = await ops.findOne<WorkItemSourceDbRecord>(FACTORY_WORK_ITEM_SOURCES_SCHEMA.name, where);
    const card = source && { work_item_id: source.work_item_id };
    // Lock the card's row before its source, the order every card write takes them in.
    if (card) await ops.updateAtomic(FACTORY_BOARD_ITEMS_SCHEMA.name, card, () => null);
    let synced = false;
    await ops.updateAtomic<WorkItemSourceDbRecord>(
      FACTORY_WORK_ITEM_SOURCES_SCHEMA.name,
      { org_id: orgId, factory_project_id: factoryProjectId, provider, external_id: externalId },
      current => {
        if (expectedRevision !== undefined && current.revision !== expectedRevision) {
          throw new WorkItemUpdateConflictError('revision');
        }
        const next = typeof patch === 'function' ? patch(current) : patch;
        if (!next) return null;
        synced = true;
        const { metadata, ...facts } = next;
        // Raw provider state can be 'closed' while normalized state is 'merged'.
        const nextMetadata =
          metadata === null
            ? null
            : {
                ...current.metadata,
                ...metadata,
                ...(next.labels !== undefined && !Object.hasOwn(metadata ?? {}, 'labels')
                  ? { labels: next.labels }
                  : {}),
                ...(next.state !== undefined && !Object.hasOwn(metadata ?? {}, 'state') ? { state: next.state } : {}),
                ...(next.author !== undefined && !Object.hasOwn(metadata ?? {}, 'author')
                  ? { author: next.author }
                  : {}),
                ...(next.key !== undefined && !Object.hasOwn(metadata ?? {}, 'identifier')
                  ? { identifier: next.key }
                  : {}),
              };
        return {
          ...facts,
          metadata: nextMetadata,
          revision: current.revision + 1,
          synced_at: new Date(),
          updated_at: new Date(),
        };
      },
    );
    // The card shows these facts but its own row did not move: stamp it so a board reload rereads it.
    if (!card || !synced) return undefined;
    const changed_at = new Date();
    await ops.updateMany(FACTORY_BOARD_ITEMS_SCHEMA.name, card, { changed_at });
    return changed_at;
  }

  /**
   * File one more external record on an existing card: a pull request on the
   * issue card it fixes. The card's primary source stays first, so the card keeps
   * reading as the issue. Attaching a source the card already holds is a no-op
   * (`attached: false`); one another card holds throws
   * {@link WorkItemSourceConflictError}. Later state for the attached record goes
   * through {@link syncWorkItemSource}, never {@link syncCard}, which writes the
   * primary source.
   */
  async attachSource({
    orgId,
    id,
    source,
    metadata,
    expectedRevision,
    cardMetadata,
  }: {
    orgId: string;
    id: string;
    source: ExternalWorkItemSource;
    metadata: Record<string, unknown> | null;
    expectedRevision?: number;
    /** Rewrites the card's own metadata in the same write that attaches the source. */
    cardMetadata?: (metadata: Record<string, unknown>) => Record<string, unknown>;
  }): Promise<{ item: Card; attached: boolean } | null> {
    let result: Awaited<ReturnType<Cards['attachSource']>>;
    try {
      result = await this.#withTransaction(async ops => {
        const cards = new Cards(ops, this.#legacyMode, undefined, this.#reviewInUse);
        const attached = await cards.attachSource(
          { org_id: orgId, id },
          { external_source: source, metadata, now: new Date() },
          expectedRevision,
          cardMetadata,
        );
        if (attached?.ownerWorkItemId) throw new WorkItemSourceConflictError(attached.ownerWorkItemId);
        if (attached?.revisionConflict) throw new WorkItemUpdateConflictError('revision');
        return attached;
      });
    } catch (error) {
      // A concurrent attach or upsert of the same record won the unique index.
      if (error instanceof UniqueViolationError && error.collection === FACTORY_WORK_ITEM_SOURCES_SCHEMA.name) {
        // Sources are unique per project, so another project's copy of the record is no owner here.
        const card = await new Cards(this.#db, this.#legacyMode, undefined, this.#reviewInUse).findOne({
          org_id: orgId,
          id,
        });
        const owner = card
          ? await this.#db.findOne<WorkItemSourceDbRecord>(FACTORY_WORK_ITEM_SOURCES_SCHEMA.name, {
              org_id: orgId,
              factory_project_id: card.factory_project_id,
              source_key: externalSourceKey(source),
            })
          : null;
        if (owner && card && owner.work_item_id === card.work_item?.id)
          return { item: toWorkItem(card), attached: false };
        throw new WorkItemSourceConflictError(owner?.work_item_id ?? 'unknown');
      }
      throw error;
    }
    return result ? { item: toWorkItem(result.row), attached: result.attached } : null;
  }

  /** Apply source facts and their process stamps in one transaction. */
  async syncCard(input: SyncCardInput): Promise<{ item: Card; previous: WorkItemPriorState } | null> {
    try {
      return await this.#withTransaction(ops => this.#syncCardIn(ops, input));
    } catch (error) {
      if (error instanceof CardRevisionMoved) throw new WorkItemUpdateConflictError('revision');
      throw error;
    }
  }

  /** `syncCard` inside a transaction; `expectedRevision` makes it throw `CardRevisionMoved` if the card moved on. */
  async #syncCardIn(
    ops: FactoryStorageOps,
    { orgId, id, userId, patch, expectedSourceRevision, fillOnly = false, expectedRevision }: SyncCardInput,
  ): Promise<{ item: Card; previous: WorkItemPriorState } | null> {
    let previous = emptyPrior();
    let stamped: Date | undefined;
    const row = await this.#cards(ops, { transaction: true }).updateAtomic({ org_id: orgId, id }, async current => {
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new CardRevisionMoved();
      previous = priorState(current);
      const item = toWorkItem(current);
      const source = item.externalSource ? primarySource(item) : null;
      if (this.#legacyMode || !source) {
        const metadata = fillOnly
          ? Object.fromEntries(
              Object.entries(patch.metadata ?? {}).filter(([key]) => current.metadata?.[key] === undefined),
            )
          : patch.metadata;
        if (fillOnly && patch.title === undefined && Object.keys(metadata ?? {}).length === 0) return null;
        return applyUpdate({ current, userId, input: { ...patch, metadata } });
      }
      const adapter = workItemProviderAdapter(item.externalSource);
      const split = splitCardMetadata(patch.metadata, adapter.providerMetadataKeys);
      if (Object.keys(split.provider ?? {}).length > 0) {
        stamped = await this.#syncWorkItemSource(ops, {
          orgId,
          factoryProjectId: item.factoryProjectId,
          provider: source.provider,
          externalId: source.externalId,
          expectedRevision: expectedSourceRevision,
          patch: currentSource => {
            const providerPatch = fillOnly
              ? Object.fromEntries(
                  Object.entries(split.provider ?? {}).filter(([key]) => currentSource.metadata?.[key] === undefined),
                )
              : split.provider;
            if (fillOnly && Object.keys(providerPatch ?? {}).length === 0) return null;
            const facts = adapter.toSource(item.externalSource, { ...currentSource.metadata, ...providerPatch });
            if (!facts) throw new Error('An external source must produce provider facts.');
            return {
              key: facts.key,
              url: facts.url,
              state: facts.state,
              labels: facts.labels,
              author: facts.author,
              metadata: facts.metadata,
            };
          },
        });
      }
      const boardPatch = Object.fromEntries(
        Object.entries(split.board ?? {}).filter(([key, value]) =>
          fillOnly
            ? item.metadata?.[key] === undefined
            : JSON.stringify(item.metadata?.[key]) !== JSON.stringify(value),
        ),
      );
      if (patch.title === undefined && Object.keys(boardPatch).length === 0) return null;
      return applyUpdate({
        current,
        userId,
        input: { ...(patch.title !== undefined ? { title: patch.title } : {}), metadata: boardPatch },
      });
    });
    if (!row) return null;
    const item = toWorkItem(row);
    // `row` was read before the source's sync stamped it; a write of the card itself stamps later.
    const changedAt = stamped && !(item.changedAt && item.changedAt > stamped) ? stamped : item.changedAt;
    return { item: { ...item, changedAt }, previous };
  }

  /**
   * Enters the board engine era of this boot: the deployment's current one when the processes
   * last booted kept board-run records as this one's engine does (or didn't), else a new one.
   */
  enterBoardEngineEra(keepsRecords: boolean): Promise<string> {
    return enterBoardEngineEra(super.ops, keepsRecords);
  }

  /** The deployment's current board-engine era, without entering one. */
  readBoardEngineEra(): Promise<string | undefined> {
    return readBoardEngineEra(super.ops);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#withTransaction(ops => this.#cards(ops, { transaction: true }).deleteMany({}));
    await super.ops.deleteMany(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, {});
    // A project with no version row is never served from cache, so this invalidates every replica.
    await super.ops.deleteMany(FACTORY_BOARD_VERSIONS_SCHEMA.name, {});
    this.#listCache.clear();
  }

  get #db(): FactoryStorageOps {
    return this.ops;
  }

  protected override get ops(): FactoryStorageOps {
    const ops = super.ops;
    // Outside a transaction a resolved write has committed, so its wake can go out at once.
    const cards = trackBoardWrites(ops, CARD_TABLES, async scope => {
      await bumpBoardVersions(ops, [scope]);
      this.#announceBoard(scope);
    });
    return trackClaimableWrites(
      trackBoardWrites(cards, QUEUE_TABLES, scope => this.#announceBoard(scope)),
      scope => this.#claimableWork(scope),
    );
  }

  /** Only legacy dry-run writes name no project, and no feed is keyed by org alone. */
  #announceBoard(scope: BoardScope): void {
    if (scope.factoryProjectId) this.#boardChanged({ orgId: scope.orgId, factoryProjectId: scope.factoryProjectId });
  }

  /** `storage.withTransaction`, bumping and announcing the board of every project it wrote once it commits. */
  async #withTransaction<T>(
    fn: (ops: FactoryStorageOps) => Promise<T>,
    options?: { isolationLevel?: 'serializable' },
  ): Promise<T> {
    const changed = new BoardScopes();
    const touched = new BoardScopes();
    const cardWritten = (scope: BoardScope) => {
      changed.add(scope);
      touched.add(scope);
    };
    let queued = new Map<string, FactoryClaimableWorkScope>();
    const run = () => {
      // A retried transaction starts over: wakes queued by the rolled-back attempt never committed.
      queued = new Map();
      return this.storage.withTransaction(
        ops =>
          fn(
            trackClaimableWrites(
              trackBoardWrites(trackBoardWrites(ops, CARD_TABLES, cardWritten), QUEUE_TABLES, touched.add),
              scope => queued.set(`${scope.orgId}\u0000${scope.factoryProjectId}`, scope),
            ),
          ),
        options,
      );
    };
    let result: T;
    try {
      result = await run();
    } catch (error) {
      // A first guard insert can race. Retry only after the failed transaction
      // rolls back; PostgreSQL cannot recover from a unique violation inside it.
      if (!(error instanceof UniqueViolationError) || error.collection !== FACTORY_WORK_ITEM_SPLIT_LOCKS_SCHEMA.name)
        throw error;
      result = await run();
    }
    try {
      await bumpBoardVersions(super.ops, changed.values());
    } finally {
      // Only after commit: a dispatcher woken earlier could miss the uncommitted row and go idle.
      for (const scope of queued.values()) this.#claimableWork(scope);
    }
    for (const scope of touched.values()) this.#announceBoard(scope);
    return result;
  }

  async #countRows(collection: string, where: CollectionWhere): Promise<number> {
    const count = this.#db.count;
    if (!count) throw new Error('[WorkItemsStorage] storage backend does not support collection counts.');
    return count.call(this.#db, collection, where);
  }

  async #withProjectRelationTransaction<T>(
    orgId: string,
    factoryProjectId: string,
    fn: (ops: FactoryStorageOps) => Promise<T>,
  ): Promise<T> {
    const key = `work-items:${orgId}:${factoryProjectId}`;
    return withInProcessProjectLock(key, () => this.#withTransaction(fn, { isolationLevel: 'serializable' }));
  }

  async #claimLeases<T>(
    table: 'factory_deferred_decisions' | 'factory_pending_starts',
    input: FactoryLeaseClaimInput,
    map: (row: GovernanceDbRow) => T,
    accept?: (row: GovernanceDbRow) => boolean,
  ): Promise<T[]> {
    const claim = () =>
      this.#withTransaction(async ops => {
        // Bounded candidate window: only rows in claimable/expirable statuses,
        // oldest first. Terminal rows (sent/succeeded/failed) accumulate over a
        // deployment's lifetime and must never be scanned per dispatch tick.
        const where = { status: { in: ['pending', 'retry', 'leased'] } };
        const claimed: T[] = [];
        // A filtered claim widens its window past rows it rejects so matching
        // rows queued behind any size of filtered-out backlog stay reachable.
        // Unfiltered claims read one window: the first claimable rows are the
        // oldest. Ties on created_at keep the store's insertion order.
        let window = Math.max(input.limit * 5, 50);
        let scanned = 0;
        let exhausted = false;
        do {
          const page = await ops.findMany<GovernanceDbRow>(table, where, {
            orderBy: [['created_at', 'asc']],
            limit: window,
          });
          exhausted = !accept || page.length < window;
          const candidates = page.slice(scanned);
          scanned = page.length;
          window *= 4;
          for (const candidate of candidates) {
            if (claimed.length >= input.limit) break;
            const availableAt = new Date(candidate.available_at as Date | string).getTime();
            const leaseExpiresAt = candidate.lease_expires_at
              ? new Date(candidate.lease_expires_at as Date | string).getTime()
              : 0;
            const claimable =
              (candidate.status === 'pending' || candidate.status === 'retry') && availableAt <= input.now.getTime();
            const expired = candidate.status === 'leased' && leaseExpiresAt <= input.now.getTime();
            if (!claimable && !expired) continue;
            if (accept && !accept(candidate)) continue;
            let didClaim = false;
            const row = await ops.updateAtomic<GovernanceDbRow>(table, { id: candidate.id }, current => {
              const currentAvailable = new Date(current.available_at as Date | string).getTime();
              const currentExpiry = current.lease_expires_at
                ? new Date(current.lease_expires_at as Date | string).getTime()
                : 0;
              const currentClaimable =
                (current.status === 'pending' || current.status === 'retry') && currentAvailable <= input.now.getTime();
              const currentExpired = current.status === 'leased' && currentExpiry <= input.now.getTime();
              if (!currentClaimable && !currentExpired) return null;
              didClaim = true;
              return {
                status: 'leased',
                attempts: Number(current.attempts) + 1,
                lease_owner: input.ownerId,
                lease_expires_at: input.leaseExpiresAt,
                // A new attempt starts clean: the previous attempt's cause no longer describes this one.
                ...(table === 'factory_deferred_decisions' ? { last_error: null, failure_code: null } : {}),
                updated_at: input.now,
              };
            });
            if (didClaim && row) claimed.push(map(row));
          }
        } while (!exhausted && claimed.length < input.limit);
        return claimed;
      });
    return claim();
  }

  async #renewLease(
    table: 'factory_deferred_decisions' | 'factory_pending_starts',
    identity: FactoryLeaseIdentity,
    leaseExpiresAt: Date,
  ): Promise<boolean> {
    let renewed = false;
    await this.#db.updateAtomic<GovernanceDbRow>(
      table,
      { id: identity.id, org_id: identity.orgId, factory_project_id: identity.factoryProjectId },
      current => {
        if (current.status !== 'leased' || current.lease_owner !== identity.ownerId) return null;
        renewed = true;
        return { lease_expires_at: leaseExpiresAt, updated_at: new Date() };
      },
    );
    return renewed;
  }

  async #completeLease(
    table: 'factory_deferred_decisions' | 'factory_pending_starts',
    identity: FactoryLeaseIdentity,
    now: Date,
    status?: 'superseded' | 'running',
  ): Promise<GovernanceDbRow | null> {
    let completed = false;
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      table,
      { id: identity.id, org_id: identity.orgId, factory_project_id: identity.factoryProjectId },
      current => {
        if (current.status !== 'leased' || current.lease_owner !== identity.ownerId) return null;
        completed = true;
        return {
          status: status ?? (table === 'factory_pending_starts' ? 'sent' : 'succeeded'),
          lease_owner: null,
          lease_expires_at: null,
          ...(table === 'factory_deferred_decisions' ? { completed_at: now } : {}),
          updated_at: now,
        };
      },
    );
    return completed ? row : null;
  }

  async #failLease(
    table: 'factory_deferred_decisions' | 'factory_pending_starts',
    input: FactoryDispatchFailureInput,
  ): Promise<GovernanceDbRow | null> {
    let failed = false;
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      table,
      { id: input.id, org_id: input.orgId, factory_project_id: input.factoryProjectId },
      current => {
        if (current.status !== 'leased' || current.lease_owner !== input.ownerId) return null;
        failed = true;
        return {
          status: input.terminal ? 'failed' : 'retry',
          ...(table === 'factory_deferred_decisions' && !input.terminal && input.advanceDeliveryGeneration !== false
            ? { delivery_generation: Number(current.delivery_generation ?? 0) + 1 }
            : {}),
          available_at: input.availableAt,
          lease_owner: null,
          lease_expires_at: null,
          ...(table === 'factory_deferred_decisions'
            ? {
                last_error: input.lastError,
                failure_code: input.failureCode,
                completed_at: input.terminal ? input.now : null,
                ...(input.terminal ? { failure_occurrence: Number(current.failure_occurrence ?? 0) + 1 } : {}),
              }
            : {}),
          updated_at: input.now,
        };
      },
    );
    return failed ? row : null;
  }

  async #listWithOps(ops: FactoryStorageOps, orgId: string, factoryProjectId: string): Promise<Card[]> {
    const rows = await this.#cards(ops, { transaction: true }).findMany(
      { org_id: orgId, factory_project_id: factoryProjectId },
      {
        orderBy: [
          ['created_at', 'desc'],
          ['id', 'desc'],
        ],
      },
    );
    return rows.map(toWorkItem);
  }

  /** The ids deleted after `from`. */
  #removedSince(scope: CollectionWhere, from: Date) {
    return super.ops.findMany<{ id: string }>(FACTORY_BOARD_ITEM_TOMBSTONES_SCHEMA.name, scope, {
      orderBy: [['deleted_at', 'asc']],
      cursor: { values: [from] },
    });
  }

  /**
   * `previous` updated with the cards changed or deleted since `since`. Reads from a few seconds
   * earlier so a writer whose clock runs behind this one is still caught.
   */
  async #listDelta(orgId: string, factoryProjectId: string, previous: readonly Card[], since: number): Promise<Card[]> {
    const from = new Date(since - LIST_DELTA_CLOCK_SKEW_MS);
    const scope = { org_id: orgId, factory_project_id: factoryProjectId };
    const [rows, tombstones] = await Promise.all([
      this.#cards(super.ops, { transaction: true }).findMany(scope, {
        orderBy: [['changed_at', 'asc']],
        cursor: { values: [from] },
      }),
      this.#removedSince(scope, from),
    ]);
    if (rows.length === 0 && tombstones.length === 0) return [...previous];
    const changed = new Map(rows.map(row => [row.id, toWorkItem(row)]));
    const deleted = new Set(tombstones.map(row => row.id));
    const items = previous.filter(item => !changed.has(item.id) && !deleted.has(item.id));
    for (const item of changed.values()) if (!deleted.has(item.id)) items.push(item);
    return items.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
  }

  /** The project's cards as {@link list} reads them, uncached, through `ops`: a transaction's, to read them in it. */
  async listWith(ops: FactoryStorageOps, { orgId, factoryProjectId }: { orgId: string; factoryProjectId: string }) {
    return this.#listWithOps(ops, orgId, factoryProjectId);
  }

  /**
   * List the org's work items for a project, newest first. Ordered on `created_at` with an id
   * tiebreak so the order is stable: `updated_at` moves under every write, which makes it useless
   * as a cursor and non-deterministic for the callers that iterate this list.
   */
  async list({ orgId, factoryProjectId }: { orgId: string; factoryProjectId: string }): Promise<Card[]> {
    const { items, cached } = await this.#listCached(orgId, factoryProjectId);
    return cached ? structuredClone(items) : items;
  }

  /**
   * Same rows as {@link list}, but shared with the list cache instead of cloned: the board poll
   * reads every card of the project every few seconds, and cloning thousands of rows per poll
   * costs more than the query the cache saves. The cached cards are frozen, so a caller that
   * writes to one throws instead of changing the board every other caller sees.
   */
  async listShared({ orgId, factoryProjectId }: { orgId: string; factoryProjectId: string }): Promise<readonly Card[]> {
    return (await this.#listCached(orgId, factoryProjectId)).items;
  }

  /**
   * Where every card of every project sits, in one read, for a walk over all cards that needs no
   * more of them. A card stored on the retired Review board, or in its stage with no board, reads
   * here as it is stored, not as {@link list} shows it. Nothing while legacy cards may still lack split rows.
   */
  async listPlacements(): Promise<CardPlacement[] | undefined> {
    if (this.#legacyMode || this.#split.pending) return undefined;
    const rows = await super.ops.findMany<{
      id: string;
      org_id: string;
      factory_project_id: string;
      board: string | null;
      stages: WorkItemStage[];
    }>(FACTORY_BOARD_ITEMS_SCHEMA.name, {});
    return rows.map(row => ({
      id: row.id,
      orgId: row.org_id,
      factoryProjectId: String(row.factory_project_id),
      board: row.board,
      stages: row.stages,
      storedAsLegacy: mayReadAsLegacyReview(row.board, row.stages),
    }));
  }

  /**
   * {@link listShared} for a reader that keeps the board between reads. `cursor` names this read.
   * Sent back as `since`, it adds what moved since that read: `changed`, the listed cards written
   * since, and `removed`, the ids no longer listed. Without them only the whole list answers: no
   * cursor or one this didn't issue, or a board showing Review cards, which move without a write.
   */
  async listSharedSince(scope: { orgId: string; factoryProjectId: string; since?: string }): Promise<{
    items: readonly Card[];
    cursor?: string;
    changed?: Card[];
    removed?: string[];
  }> {
    const { items, readFrom } = await this.#listCached(scope.orgId, scope.factoryProjectId);
    if (readFrom === undefined || items.some(card => card.board === LEGACY_REVIEW_BOARD)) return { items };
    const cursor = String(readFrom);
    if (scope.since === undefined) return { items, cursor };
    // The reader holds this very list.
    if (scope.since === cursor) return { items, cursor, changed: [], removed: [] };
    // Answered from `items`, the list `cursor` names, so the two agree: a write that list doesn't
    // hold yet is left for the read that sends `cursor` back.
    const from = new Date(Number(scope.since) - LIST_DELTA_CLOCK_SKEW_MS);
    const gone = await this.#removedSince({ org_id: scope.orgId, factory_project_id: scope.factoryProjectId }, from);
    const removed = new Set(gone.map(row => row.id));
    const changed = items.filter(card => {
      removed.delete(card.id);
      return card.changedAt && new Date(card.changedAt) > from;
    });
    return { items, cursor, changed, removed: [...removed] };
  }

  /**
   * `cached` is true when `items` is shared with other callers, which callers that mutate must clone.
   * `readFrom` is when the read that produced a cached `items` began.
   */
  async #listCached(
    orgId: string,
    factoryProjectId: string,
  ): Promise<{ items: Card[]; cached: boolean; readFrom?: number }> {
    const key = `${orgId}\u0000${factoryProjectId}`;
    // Read the version before the rows: a write that lands in between bumps it again afterwards,
    // so the next call refetches instead of trusting a snapshot taken before that write.
    const version = await readBoardVersion(super.ops, orgId, factoryProjectId);
    const hit = this.#listCache.get(key);
    if (version && hit?.version === version && Date.now() - hit.takenAt < LIST_CACHE_TTL_MS) {
      return { items: hit.items, cached: true, readFrom: hit.readFrom };
    }
    if (!version) {
      const items = await this.#listWithOps(super.ops, orgId, factoryProjectId);
      this.#listCache.delete(key);
      return { items, cached: false };
    }
    const inFlight = this.#listInFlight.get(key);
    if (inFlight?.version === version && Date.now() - inFlight.startedAt < LIST_CACHE_TTL_MS) {
      return { items: await inFlight.items, cached: true, readFrom: inFlight.startedAt };
    }
    const startedAt = Date.now();
    // Within the TTL a version change only needs the cards changed since the last read; the TTL
    // still forces a full read as a backstop for anything a delta could miss. A board showing
    // Review cards is read whole: closing its last open one moves the others without writing them.
    const delta =
      hit && startedAt - hit.takenAt < LIST_CACHE_TTL_MS && !hit.items.some(card => card.board === LEGACY_REVIEW_BOARD);
    const read = (
      delta
        ? this.#listDelta(orgId, factoryProjectId, hit.items, hit.readFrom)
        : this.#listWithOps(super.ops, orgId, factoryProjectId)
    ).then(deepFreeze);
    this.#listInFlight.set(key, { version, startedAt, items: read });
    try {
      const items = await read;
      if (this.#listInFlight.get(key)?.items === read) {
        this.#listCache.delete(key);
        this.#listCache.set(key, {
          version,
          takenAt: delta ? hit.takenAt : Date.now(),
          readFrom: startedAt,
          items,
        });
        if (this.#listCache.size > LIST_CACHE_MAX_PROJECTS) {
          this.#listCache.delete(this.#listCache.keys().next().value!);
        }
      }
      return { items, cached: true, readFrom: startedAt };
    } finally {
      if (this.#listInFlight.get(key)?.items === read) this.#listInFlight.delete(key);
    }
  }

  /**
   * The cards linked to `item` in its project, its parent and its children, newest first as
   * {@link list} orders them. Read by id and by the parent index, so the cost does not grow with
   * the board.
   */
  async listLinked({ item, limit }: { item: Card; limit: number }): Promise<Card[]> {
    const cards = this.#cards(this.#db, { transaction: false });
    const scope = { org_id: item.orgId, factory_project_id: item.factoryProjectId };
    const [parent, children] = await Promise.all([
      item.parentWorkItemId ? cards.findOne({ ...scope, id: item.parentWorkItemId }) : null,
      cards.findMany(
        { ...scope, parent_work_item_id: item.id },
        {
          orderBy: [
            ['created_at', 'desc'],
            ['id', 'desc'],
          ],
          limit,
        },
      ),
    ]);
    return (parent ? [parent, ...children] : children)
      .map(toWorkItem)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
      .slice(0, limit);
  }

  async listByIds({
    orgId,
    factoryProjectId,
    ids,
  }: {
    orgId: string;
    factoryProjectId: string;
    ids: string[];
  }): Promise<Card[]> {
    if (ids.length === 0) return [];
    const rows = await this.#cards(this.#db, { transaction: false }).findMany({
      org_id: orgId,
      factory_project_id: factoryProjectId,
      id: { in: [...new Set(ids)] },
    });
    return rows.map(toWorkItem);
  }

  /**
   * Strip every ref to a retired session; matching happens in app code because
   * `findMany` cannot reach inside the `sessions` JSON column.
   * ponytail: org-wide scan per session delete; JSON-path query if it measures.
   */
  async clearSessionReferences({ orgId, sessionId }: { orgId: string; sessionId: string }): Promise<number> {
    const rows = await this.#db.findMany<Pick<WorkItemDbRow, 'id' | 'sessions'> & Record<string, unknown>>(
      this.#legacyMode ? WORK_ITEMS_SCHEMA.name : FACTORY_BOARD_ITEMS_SCHEMA.name,
      { org_id: orgId },
    );
    if (this.#split.pending) {
      // An uncopied card holding the session would bring the reference back when copied; the
      // update below copies it first.
      const split = new Set(rows.map(row => row.id));
      const legacy = await this.#db.findMany<Pick<WorkItemDbRow, 'id' | 'sessions'> & Record<string, unknown>>(
        WORK_ITEMS_SCHEMA.name,
        { org_id: orgId },
      );
      rows.push(...legacy.filter(row => !split.has(row.id)));
    }
    const holding = rows.filter(row => Object.values(row.sessions).some(ref => ref.sessionId === sessionId));
    let cleared = 0;
    for (const row of holding) {
      let changed = false;
      await this.#withTransaction(ops =>
        this.#cards(ops, { transaction: true }).updateAtomic({ id: row.id }, current => {
          const kept = Object.entries(current.sessions).filter(([, ref]) => ref.sessionId !== sessionId);
          if (kept.length === Object.keys(current.sessions).length) return null;
          changed = true;
          return { sessions: Object.fromEntries(kept), revision: current.revision + 1, updated_at: new Date() };
        }),
      );
      if (changed) cleared += 1;
    }
    return cleared;
  }

  async getByProjectSource({
    orgId,
    factoryProjectId,
    source,
  }: {
    orgId: string;
    factoryProjectId: string;
    source: ExternalWorkItemSource;
  }): Promise<Card | null> {
    const row = await this.#cards(this.#db, { transaction: false }).findOne({
      org_id: orgId,
      factory_project_id: factoryProjectId,
      source_key: externalSourceKey(source),
    });
    return row ? toWorkItem(row) : null;
  }

  async get({ orgId, id }: { orgId: string; id: string }): Promise<Card | null> {
    const row = await this.#cards(this.#db, { transaction: false }).findOne({ org_id: orgId, id });
    return row ? toWorkItem(row) : null;
  }

  /**
   * Resolve the card a platform thread created, given only its external source.
   * Bare of org/project because an inbound platform message carries neither: an
   * unlinked sender has no tenant. Tenant safety rides on the key's
   * `workspaceId` instead. Ambiguous matches resolve to nothing, not a guess.
   */
  async getBySource(source: ExternalWorkItemSource): Promise<Card | null> {
    const rows = await this.#cards(this.#db, { transaction: false }).findMany({
      source_key: externalSourceKey(source),
    });
    return rows.length === 1 ? toWorkItem(rows[0]!) : null;
  }

  /**
   * Every card in the org that was linked from one external source, across
   * Factory projects. Source keys are unique per project, not per org, so an
   * issue whose routing moved between projects can own one card in each; intake
   * consults this before creating another.
   */
  async listBySource({ orgId, source }: { orgId: string; source: ExternalWorkItemSource }): Promise<Card[]> {
    const rows = await this.#cards(this.#db, { transaction: false }).findMany({
      org_id: orgId,
      source_key: externalSourceKey(source),
    });
    return rows.map(toWorkItem);
  }

  async getForProject(orgId: string, factoryProjectId: string, id: string): Promise<Card | null> {
    const row = await this.#cards(this.#db, { transaction: false }).findOne({
      id,
      org_id: orgId,
      factory_project_id: factoryProjectId,
    });
    return row ? toRow(row) : null;
  }

  async getTransitionResultByIngress(
    orgId: string,
    factoryProjectId: string,
    identity: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_rule_ingress', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      identity,
    });
    return (row?.result as Record<string, unknown> | undefined) ?? null;
  }

  async listRecordedIngress(
    orgId: string,
    factoryProjectId: string,
    identities: readonly string[],
  ): Promise<Set<string>> {
    if (identities.length === 0) return new Set();
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_rule_ingress', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      identity: { in: [...new Set(identities)] },
    });
    return new Set(rows.map(row => String(row.identity)));
  }

  async commitTransition(input: CommitFactoryTransitionInput): Promise<CommitFactoryTransitionResult> {
    const commit = (): Promise<CommitFactoryTransitionResult> =>
      this.#withTransaction<CommitFactoryTransitionResult>(async ops => {
        const prior = await ops.findOne<GovernanceDbRow>('factory_rule_ingress', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          identity: input.ingress.identity,
        });
        if (prior) {
          // Read through the transaction: on a single-connection database the
          // root client waits for this transaction, which would never finish.
          const row = await this.#cards(ops, { transaction: true }).findOne({
            id: input.workItemId,
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
          });
          return { status: 'replayed', item: row ? toRow(row) : null, result: prior.result as Record<string, unknown> };
        }

        // Locked before the child's finish time is read, so a parent entering its waiting phase at
        // the same moment either is seen waiting here or sees this child finished.
        const parent = input.family?.finishes ? await this.#lockParent(ops, input) : null;
        const now = new Date();
        let item: Card | null = null;
        let moved = false;
        let movedBoard = false;
        let code: string | null = null;
        let reason: string | null = null;
        let result: Record<string, unknown>;
        const updated = await this.#cards(ops, { transaction: true }).updateAtomic(
          {
            id: input.workItemId,
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
          },
          async row => {
            const existing = toRow(row);
            item = existing;
            if (existing.revision !== input.expectedRevision) {
              code = 'stale';
              reason = REVISION_CONFLICT_REASON;
              return null;
            }
            if (input.activeBindingId && !(await this.#lockActiveBinding(ops, existing, input.activeBindingId))) {
              code = 'binding_revoked';
              reason = 'Factory run binding is no longer active.';
              return null;
            }
            if (input.evaluation.outcome === 'rejected') {
              code = input.evaluation.code;
              reason = input.evaluation.reason;
              return null;
            }
            const arm = input.autonomy === 'arm' && !existing.autonomyArmedAt;
            const disarm = input.autonomy === 'disarm' && existing.autonomyArmedAt !== null;
            const accept = input.accept === true && !existing.acceptedAt;
            const triageType = existing.triageType ?? input.triageType ?? null;
            const classified = triageType !== existing.triageType;
            const changesBoard = input.destinationBoard !== undefined && input.destinationBoard !== existing.board;
            movedBoard = changesBoard;
            if (!changesBoard && existing.stages.length === 1 && existing.stages[0] === input.destinationStage) {
              // Classification is part of a terminal handoff, so unlike an
              // autonomy flip alone it is a revisioned work-item change.
              return arm || disarm || accept || classified
                ? patchColumns({
                    ...(arm ? { autonomyArmedAt: now } : {}),
                    ...(disarm ? { autonomyArmedAt: null } : {}),
                    ...(accept ? { acceptedAt: now } : {}),
                    ...(classified ? { triageType, revision: existing.revision + 1, updatedAt: now } : {}),
                  })
                : null;
            }
            moved = true;
            return patchColumns({
              ...(arm ? { autonomyArmedAt: now } : {}),
              ...(disarm ? { autonomyArmedAt: null } : {}),
              ...(accept ? { acceptedAt: now } : {}),
              ...(classified ? { triageType } : {}),
              ...(changesBoard ? { board: input.destinationBoard } : {}),
              ...(input.metadata ? { metadata: { ...(row.metadata ?? {}), ...input.metadata } } : {}),
              stages: [input.destinationStage],
              // On another board, a phase of the same name is a new one: leave every phase, then enter it.
              stageHistory: changesBoard
                ? applyStageTransition(
                    applyStageTransition(existing.stageHistory, existing.stages, [], input.actorId, now),
                    [],
                    [input.destinationStage],
                    input.actorId,
                    now,
                  )
                : applyStageTransition(
                    existing.stageHistory,
                    existing.stages,
                    [input.destinationStage],
                    input.actorId,
                    now,
                  ),
              revision: existing.revision + 1,
              updatedAt: now,
            });
          },
        );
        if (updated) item = toRow(updated);
        if (!item) {
          code = input.evaluation.outcome === 'rejected' ? input.evaluation.code : 'invalid_transition';
          reason = input.evaluation.outcome === 'rejected' ? input.evaluation.reason : 'Work item not found.';
        }
        const outcome: 'accepted' | 'rejected' =
          item && code === null && input.evaluation.outcome === 'accepted' ? 'accepted' : 'rejected';
        result =
          outcome === 'accepted'
            ? {
                status: 'accepted',
                transitionId: input.ingress.transitionId,
                itemId: item!.id,
                revision: item!.revision,
                stage: input.destinationStage,
                decisions: input.evaluation.outcome === 'accepted' ? input.evaluation.decisions : [],
              }
            : { status: 'rejected', transitionId: input.ingress.transitionId, itemId: input.workItemId, code, reason };
        // A stale revision only lost a race with another write; recording it
        // under this identity would replay the loss to every retry, so a
        // re-read at the current revision could never commit the transition.
        if (code === 'stale') return { status: 'committed', item, result };
        const ingress = await ops.insertOne<GovernanceDbRow>('factory_rule_ingress', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          identity: input.ingress.identity,
          result,
          created_at: now,
        });
        if (item) {
          const evaluation = await ops.insertOne<GovernanceDbRow>('factory_rule_evaluations', {
            ingress_id: ingress.id,
            created_at: now,
          });
          if (outcome === 'accepted' && input.evaluation.outcome === 'accepted') {
            const queue = [
              ...input.evaluation.decisions.map(decision => ({
                workItemId: item!.id,
                decision,
                causalChain: input.causalChain,
              })),
              // A child's result is new work for the parent, not a rule reacting to itself.
              ...(moved && input.family
                ? (await this.#resumesOnChild(ops, input.family, item, parent)).map(({ card, to }) => ({
                    workItemId: card.id,
                    decision: {
                      type: 'transition',
                      idempotencyKey: `child-finished:${input.ingress.transitionId}:${card.id}`,
                      board: to.board,
                      stage: to.stage,
                      onlyFrom: to.from,
                    } as Record<string, unknown>,
                    causalChain: [],
                  }))
                : []),
            ];
            for (const [index, { workItemId, decision, causalChain }] of queue.entries()) {
              // Consent pre-approves only the runs this same commit queues.
              const approvedBy = decision.type === 'invokeSkill' ? (input.consentedBy ?? null) : null;
              await ops.insertOne<GovernanceDbRow>('factory_deferred_decisions', {
                org_id: input.orgId,
                factory_project_id: input.factoryProjectId,
                evaluation_id: evaluation.id,
                work_item_id: workItemId,
                source_key: decisionSourceKey(decision),
                idempotency_key: String(decision.idempotencyKey),
                causal_chain: causalChain,
                actor: null,
                decision,
                status: 'pending',
                attempts: 0,
                delivery_generation: 0,
                available_at: now,
                lease_owner: null,
                lease_expires_at: null,
                last_error: null,
                approved_at: approvedBy ? now : null,
                approved_by: approvedBy,
                completed_at: null,
                created_at: new Date(now.getTime() + index),
                updated_at: now,
              });
            }
          }
        }
        if (item && outcome === 'accepted' && movedBoard) {
          // Runs the old board proposed, and its failures awaiting a retry, mean nothing on the
          // new board. Retired inside this transaction, the move and the supersession land or
          // fail together — and a proposal filed after the move is never caught by mistake.
          // Live runs never reach here: a busy card's move is refused before commit.
          const stranded = await ops.findMany<GovernanceDbRow>('factory_deferred_decisions', {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            work_item_id: item.id,
            status: { in: ['proposed', 'failed'] },
          });
          for (const row of stranded) {
            await ops.updateAtomic<GovernanceDbRow>(
              'factory_deferred_decisions',
              { id: row.id, org_id: input.orgId, factory_project_id: input.factoryProjectId },
              current =>
                current.status === row.status
                  ? {
                      status: 'superseded',
                      updated_at: now,
                      ...(row.status === 'proposed' ? { completed_at: now } : {}),
                    }
                  : null,
            );
            await ops.deleteMany(
              'factory_attention_receipts',
              row.status === 'proposed'
                ? proposalReceiptFilter(input.orgId, input.factoryProjectId, String(row.id))
                : {
                    org_id: input.orgId,
                    factory_project_id: input.factoryProjectId,
                    kind: 'automation-failed',
                    source_id: String(row.id),
                    occurrence: Number(row.failure_occurrence ?? 0),
                  },
            );
          }
        }
        return { status: 'committed', item, result };
      });
    try {
      return await commit();
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      return commit();
    }
  }

  async commitRuleEvaluation(input: CommitFactoryRuleEvaluationInput): Promise<CommitFactoryRuleEvaluationResult> {
    const commit = () =>
      this.#withTransaction<CommitFactoryRuleEvaluationResult>(async ops => {
        const prior = await ops.findOne<GovernanceDbRow>('factory_rule_ingress', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          identity: input.ingress.identity,
        });
        const claimed = input.claim
          ? await ops.findOne<GovernanceDbRow>('factory_rule_ingress', {
              org_id: input.orgId,
              factory_project_id: input.factoryProjectId,
              identity: input.claim,
            })
          : null;
        if (!prior && claimed)
          return { status: 'replayed' as const, result: claimed.result as Record<string, unknown> };
        if (prior) {
          const result = prior.result as Record<string, unknown>;
          const decisions = Array.isArray(result.decisions) ? result.decisions : [];
          const evaluation = await ops.findOne<GovernanceDbRow>('factory_rule_evaluations', { ingress_id: prior.id });
          for (const decision of decisions) {
            if (
              !evaluation ||
              !decision ||
              typeof decision !== 'object' ||
              (decision as Record<string, unknown>).type !== 'upsertLinkedWorkItem' ||
              !isWorkItemSource((decision as Record<string, unknown>).source) ||
              typeof (decision as Record<string, unknown>).sourceKey !== 'string' ||
              typeof (decision as Record<string, unknown>).idempotencyKey !== 'string'
            ) {
              continue;
            }
            const materialization = decision as Record<string, unknown> & {
              source: WorkItemSource;
              sourceKey: string;
              idempotencyKey: string;
            };
            const item = await this.#cards(ops, { transaction: true }).findOne({
              org_id: input.orgId,
              factory_project_id: input.factoryProjectId,
              source_key: externalSourceKey(
                externalSourceForWorkItem(materialization.source, materialization.sourceKey),
              ),
            });
            if (item) continue;
            await ops.updateAtomic<GovernanceDbRow>(
              'factory_deferred_decisions',
              {
                org_id: input.orgId,
                factory_project_id: input.factoryProjectId,
                evaluation_id: evaluation.id,
                idempotency_key: materialization.idempotencyKey,
              },
              current =>
                current.status === 'succeeded'
                  ? {
                      status: 'retry',
                      attempts: 0,
                      available_at: input.now,
                      lease_owner: null,
                      lease_expires_at: null,
                      last_error: null,
                      completed_at: null,
                      updated_at: input.now,
                    }
                  : null,
            );
          }
          return { status: 'replayed' as const, result };
        }
        // Read under the card's row lock, held to commit: a card write can't land between the
        // revision check and the ingress (and claim) this records.
        const itemRow = input.workItemId
          ? await this.#cards(ops, { transaction: true }).updateAtomic(
              { id: input.workItemId, org_id: input.orgId, factory_project_id: input.factoryProjectId },
              () => null,
            )
          : null;
        if (input.workItemId !== null && !itemRow) return { status: 'missing' as const };
        const item = itemRow ? toRow(itemRow) : null;
        // A lost revision race is not a verdict on the event: persisting it would
        // make every redelivery replay an empty result, so record nothing.
        if (item !== null && item.revision !== input.expectedRevision) return { status: 'stale' as const };
        if (item !== null && input.cardMetadata && input.expectedRevision !== null) {
          await this.#syncCardIn(ops, {
            orgId: input.orgId,
            id: item.id,
            userId: input.cardMetadata.userId,
            patch: { metadata: input.cardMetadata.metadata },
            expectedRevision: input.expectedRevision,
          });
        }
        const outcome = input.outcome.status;
        const code = input.outcome.code ?? null;
        const reason = input.outcome.reason ?? null;
        const decisions = outcome === 'accepted' ? input.decisions : [];
        const result = {
          status: outcome,
          itemId: item?.id ?? null,
          revision: item?.revision ?? null,
          code,
          reason,
          decisions,
        };
        const ingress = await ops.insertOne<GovernanceDbRow>('factory_rule_ingress', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          identity: input.ingress.identity,
          result,
          created_at: input.now,
        });
        // Only an evaluation that acts claims the event: one that decided nothing leaves it to another.
        if (input.claim && decisions.length > 0) {
          await ops.insertOne<GovernanceDbRow>('factory_rule_ingress', {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            identity: input.claim,
            result,
            created_at: input.now,
          });
        }
        const evaluation = await ops.insertOne<GovernanceDbRow>('factory_rule_evaluations', {
          ingress_id: ingress.id,
          created_at: input.now,
        });
        for (const [effectOrdinal, decision] of decisions.entries()) {
          const idempotencyKey = String(decision.idempotencyKey);
          // A key an earlier event already queued is that same decision: keep the first one.
          const queued = await ops.findOne<GovernanceDbRow>('factory_deferred_decisions', {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            idempotency_key: idempotencyKey,
          });
          if (queued) continue;
          const approvedBy = decision.type === 'invokeSkill' ? (input.consentedBy ?? null) : null;
          await ops.insertOne<GovernanceDbRow>('factory_deferred_decisions', {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            evaluation_id: evaluation.id,
            work_item_id: item?.id ?? null,
            source_key: decisionSourceKey(decision),
            idempotency_key: idempotencyKey,
            causal_chain: input.causalChain,
            actor: input.actor,
            decision,
            status: 'pending',
            attempts: 0,
            delivery_generation: 0,
            available_at: input.now,
            lease_owner: null,
            lease_expires_at: null,
            last_error: null,
            completed_at: null,
            approved_at: approvedBy ? input.now : null,
            approved_by: approvedBy,
            created_at: new Date(input.now.getTime() + effectOrdinal),
            updated_at: input.now,
          });
        }
        return { status: 'committed' as const, result };
      });
    const attempt = async (): Promise<CommitFactoryRuleEvaluationResult> => {
      try {
        return await commit();
      } catch (error) {
        // Another write moved the card between the revision check and the locked card write.
        if (error instanceof CardRevisionMoved) return { status: 'stale' };
        throw error;
      }
    };
    // A concurrent write of the same ingress or of one of its decision keys rolls this commit
    // back; the retry then reads that row. Each collision settles one key, so one retry per
    // decision (plus the ingress) is enough.
    for (let retries = input.decisions.length + (input.claim ? 2 : 1); ; retries--) {
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof UniqueViolationError) || retries === 0) throw error;
      }
    }
  }

  async getToolResultCursor(
    orgId: string,
    factoryProjectId: string,
    bindingId: string,
  ): Promise<FactoryToolResultCursorRecord | null> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_tool_result_cursors', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      binding_id: bindingId,
    });
    return row
      ? {
          bindingId: String(row.binding_id),
          orgId: row.org_id,
          factoryProjectId: String(row.factory_project_id),
          lastMessageCreatedAt: row.last_message_created_at as Date,
          updatedAt: row.updated_at as Date,
        }
      : null;
  }

  async advanceToolResultCursor(cursor: FactoryToolResultCursorRecord): Promise<void> {
    const current = await this.getToolResultCursor(cursor.orgId, cursor.factoryProjectId, cursor.bindingId);
    if (current && current.lastMessageCreatedAt > cursor.lastMessageCreatedAt) return;
    await this.#db.upsertOne<GovernanceDbRow>('factory_tool_result_cursors', ['binding_id'], {
      binding_id: cursor.bindingId,
      org_id: cursor.orgId,
      factory_project_id: cursor.factoryProjectId,
      last_message_created_at: cursor.lastMessageCreatedAt,
      updated_at: cursor.updatedAt,
    });
  }

  async listDeferredDecisions(
    orgId: string,
    factoryProjectId: string,
    /** `newest`: only that many of the most recent, still oldest first. */
    filter: { statuses?: readonly string[]; workItemId?: string; newest?: number } = {},
  ): Promise<FactoryDeferredDecisionRecord[]> {
    const rows = await this.#db.findMany<GovernanceDbRow>(
      'factory_deferred_decisions',
      {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        ...(filter.statuses ? { status: { in: [...filter.statuses] } } : {}),
        ...(filter.workItemId ? { work_item_id: filter.workItemId } : {}),
      },
      filter.newest === undefined
        ? { orderBy: [['created_at', 'asc']] }
        : {
            orderBy: [
              ['created_at', 'desc'],
              ['id', 'desc'],
            ],
            limit: filter.newest,
          },
    );
    return (filter.newest === undefined ? rows : rows.toReversed()).map(toDeferredDecision);
  }

  async listDecisionsForEvaluations(
    orgId: string,
    factoryProjectId: string,
    evaluationIds: string[],
  ): Promise<FactoryDeferredDecisionRecord[]> {
    if (evaluationIds.length === 0) return [];
    return (
      await this.#db.findMany<GovernanceDbRow>('factory_deferred_decisions', {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        evaluation_id: { in: [...new Set(evaluationIds)] },
      })
    ).map(toDeferredDecision);
  }

  /** Read a bounded newest-first status page without exposing another tenant. */
  async listDeferredDecisionPage(input: FactoryDeferredDecisionPageInput): Promise<FactoryDeferredDecisionPage> {
    const rows = await this.#db.findMany<GovernanceDbRow>(
      'factory_deferred_decisions',
      {
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
        ...(input.statuses ? { status: { in: input.statuses } } : {}),
      },
      {
        orderBy: [
          ['created_at', 'desc'],
          ['id', 'desc'],
        ],
        limit: input.limit + 1,
        ...(input.before ? { cursor: { values: [input.before.createdAt, input.before.id] } } : {}),
      },
    );
    return { decisions: rows.slice(0, input.limit).map(toDeferredDecision), hasMore: rows.length > input.limit };
  }

  /** Newest-parked-first keyset over one status, on the `updated_at` the status was stamped. */
  async listDecisionPageByStatus(input: FactoryDecisionStatusPageInput): Promise<FactoryDeferredDecisionPage> {
    const rows = await this.#db.findMany<GovernanceDbRow>(
      'factory_deferred_decisions',
      {
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
        status: input.status,
      },
      {
        orderBy: [
          ['updated_at', 'desc'],
          ['id', 'desc'],
        ],
        limit: input.limit + 1,
        ...(input.before ? { cursor: { values: [input.before.occurredAt, input.before.id] } } : {}),
      },
    );
    return { decisions: rows.slice(0, input.limit).map(toDeferredDecision), hasMore: rows.length > input.limit };
  }

  async countDeferredDecisionsByStatuses({
    orgId,
    factoryProjectId,
    statuses,
  }: {
    orgId: string;
    factoryProjectId: string;
    statuses: FactoryDispatchStatus[];
  }): Promise<number> {
    return this.#countRows('factory_deferred_decisions', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      status: { in: statuses },
    });
  }

  async getDeferredDecision(
    orgId: string,
    factoryProjectId: string,
    decisionId: string,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_deferred_decisions', {
      id: decisionId,
      org_id: orgId,
      factory_project_id: factoryProjectId,
    });
    return row ? toDeferredDecision(row) : null;
  }

  async listAttentionReceipts({
    orgId,
    factoryProjectId,
    userId,
    identities,
  }: {
    orgId: string;
    factoryProjectId: string;
    userId: string;
    identities: FactoryAttentionIdentity[];
  }): Promise<FactoryAttentionReceiptRecord[]> {
    if (identities.length === 0) return [];
    const requested = new Set(
      identities.map(identity => `${identity.kind}\0${identity.sourceId}\0${identity.occurrence}`),
    );
    const sourceIds = [...new Set(identities.map(identity => identity.sourceId))];
    const kinds = [...new Set(identities.map(identity => identity.kind))];
    const receipts: FactoryAttentionReceiptRecord[] = [];
    for (let index = 0; index < sourceIds.length; index += ATTENTION_RECEIPT_QUERY_BATCH_SIZE) {
      const rows = await this.#db.findMany<GovernanceDbRow>('factory_attention_receipts', {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        user_id: userId,
        kind: { in: kinds },
        source_id: { in: sourceIds.slice(index, index + ATTENTION_RECEIPT_QUERY_BATCH_SIZE) },
      });
      receipts.push(
        ...rows
          .map(toAttentionReceipt)
          .filter(receipt => requested.has(`${receipt.kind}\0${receipt.sourceId}\0${receipt.occurrence}`)),
      );
    }
    return receipts;
  }

  async countAttentionReceipts({
    orgId,
    factoryProjectId,
    userId,
    kind,
    state,
  }: {
    orgId: string;
    factoryProjectId: string;
    userId: string;
    kind: FactoryAttentionKind;
    state?: FactoryAttentionReceiptState;
  }): Promise<number> {
    return this.#countRows('factory_attention_receipts', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      user_id: userId,
      kind,
      ...(state ? { state } : {}),
    });
  }

  async deleteAttentionReceipts({
    orgId,
    factoryProjectId,
    userId,
    identities,
  }: {
    orgId: string;
    factoryProjectId: string;
    /** Restrict to one user's receipts (a removed mention must keep other users' read state). */
    userId?: string;
    identities: FactoryAttentionIdentity[];
  }): Promise<void> {
    const unique = [
      ...new Map(
        identities.map(identity => [`${identity.kind}\0${identity.sourceId}\0${identity.occurrence}`, identity]),
      ).values(),
    ];
    for (let index = 0; index < unique.length; index += ATTENTION_RECEIPT_WRITE_BATCH_SIZE) {
      await Promise.all(
        unique.slice(index, index + ATTENTION_RECEIPT_WRITE_BATCH_SIZE).map(identity =>
          this.#db.deleteMany('factory_attention_receipts', {
            org_id: orgId,
            factory_project_id: factoryProjectId,
            ...(userId ? { user_id: userId } : {}),
            kind: identity.kind,
            source_id: identity.sourceId,
            occurrence: identity.occurrence,
          }),
        ),
      );
    }
  }

  async setAttentionReceipt(input: SetAttentionReceiptInput): Promise<FactoryAttentionReceiptRecord | null> {
    return this.#retryAttentionReceiptWrite(() =>
      this.#withTransaction(ops => this.#setAttentionReceiptWithOps(ops, input)),
    );
  }

  async #retryAttentionReceiptWrite<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      return write();
    }
  }

  /**
   * Per-kind currency predicate: a receipt may only target a source that still
   * projects an attention item FOR THIS USER — otherwise the route answers
   * 409. Without the mention-row check, any member could write receipts
   * against arbitrary comment ids and permanently skew their own badge math.
   */
  async #attentionSourceIsCurrent(
    ops: FactoryStorageOps,
    {
      orgId,
      factoryProjectId,
      userId,
      identity,
    }: { orgId: string; factoryProjectId: string; userId: string; identity: FactoryAttentionIdentity },
  ): Promise<boolean> {
    if (identity.kind === 'automation-failed') {
      let currentOccurrence = false;
      const decision = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: identity.sourceId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          currentOccurrence =
            current.status === 'failed' && Number(current.failure_occurrence ?? 0) === identity.occurrence;
          return null;
        },
      );
      return Boolean(decision) && currentOccurrence;
    }
    if (identity.kind === 'automation-proposed') {
      let parked = false;
      const decision = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: identity.sourceId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          parked = current.status === 'proposed' && identity.occurrence === 0;
          return null;
        },
      );
      return Boolean(decision) && parked;
    }
    // A parked session has no row here; the route checks it against the live registry.
    return true;
  }

  async #setAttentionReceiptWithOps(
    ops: FactoryStorageOps,
    { orgId, factoryProjectId, userId, identity, action, now }: SetAttentionReceiptInput,
  ): Promise<FactoryAttentionReceiptRecord | null> {
    if (!(await this.#attentionSourceIsCurrent(ops, { orgId, factoryProjectId, userId, identity }))) return null;

    const where = {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      user_id: userId,
      kind: identity.kind,
      source_id: identity.sourceId,
      occurrence: identity.occurrence,
    };
    const existing = await ops.findOne<GovernanceDbRow>('factory_attention_receipts', where);
    if (!existing) {
      return toAttentionReceipt(
        await ops.insertOne<GovernanceDbRow>('factory_attention_receipts', {
          ...where,
          state: action === 'archive' ? 'archived' : 'read',
          read_at: now,
          archived_at: action === 'archive' ? now : null,
          created_at: now,
          updated_at: now,
        }),
      );
    }
    const row = await ops.updateAtomic<GovernanceDbRow>(
      'factory_attention_receipts',
      { id: existing.id, ...where },
      current => {
        const preserveArchive = action === 'read' && current.state === 'archived';
        const archived = action === 'archive' || preserveArchive;
        return {
          state: archived ? 'archived' : 'read',
          read_at: current.read_at,
          archived_at: action === 'archive' ? now : archived ? (current.archived_at ?? now) : null,
          updated_at: now,
        };
      },
    );
    return row ? toAttentionReceipt(row) : null;
  }

  async markAttentionReceiptsRead({
    orgId,
    factoryProjectId,
    userId,
    identities,
    now,
  }: {
    orgId: string;
    factoryProjectId: string;
    userId: string;
    identities: FactoryAttentionIdentity[];
    now: Date;
  }): Promise<void> {
    const uniqueIdentities = [
      ...new Map(
        identities.map(identity => [`${identity.kind}\0${identity.sourceId}\0${identity.occurrence}`, identity]),
      ).values(),
    ];
    for (let index = 0; index < uniqueIdentities.length; index += ATTENTION_RECEIPT_WRITE_BATCH_SIZE) {
      const batch = uniqueIdentities.slice(index, index + ATTENTION_RECEIPT_WRITE_BATCH_SIZE);
      await this.#retryAttentionReceiptWrite(() =>
        this.#withTransaction(async ops => {
          for (const identity of batch) {
            await this.#setAttentionReceiptWithOps(ops, {
              orgId,
              factoryProjectId,
              userId,
              identity,
              action: 'read',
              now,
            });
          }
        }),
      );
    }
  }

  async claimDeferredDecisions(input: FactoryDeferredDecisionClaimInput): Promise<FactoryDeferredDecisionRecord[]> {
    const filter = input.decisionFilter;
    const accept = filter
      ? (row: GovernanceDbRow) =>
          filter(decisionRowPayload(row.decision), {
            actor:
              jsonRowValue(
                row.actor,
                (value): value is Record<string, unknown> =>
                  typeof value === 'object' && value !== null && !Array.isArray(value),
              ) ?? null,
            causalChain:
              jsonRowValue(row.causal_chain, (value): value is FactoryDecisionProvenance['causalChain'] =>
                Array.isArray(value),
              ) ?? [],
          })
      : undefined;
    return this.#claimLeases('factory_deferred_decisions', input, toDeferredDecision, accept);
  }

  async renewDeferredDecisionLease(identity: FactoryLeaseIdentity, leaseExpiresAt: Date): Promise<boolean> {
    return this.#renewLease('factory_deferred_decisions', identity, leaseExpiresAt);
  }

  async completeDeferredDecision(
    identity: FactoryLeaseIdentity,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    const row = await this.#completeLease('factory_deferred_decisions', identity, now);
    return row ? toDeferredDecision(row) : null;
  }

  /** Settle a leased decision whose card moved on before it could act: nothing ran, and nothing needs a person. */
  async supersedeLeasedDecision(
    identity: FactoryLeaseIdentity,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    const row = await this.#completeLease('factory_deferred_decisions', identity, now, 'superseded');
    return row ? toDeferredDecision(row) : null;
  }

  /**
   * Hand a leased decision back untouched until `availableAt`: it could not act yet and did
   * nothing, so the claim is not an attempt and leaves no error behind.
   */
  async postponeDeferredDecision(
    identity: FactoryLeaseIdentity,
    availableAt: Date,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    let postponed = false;
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      'factory_deferred_decisions',
      { id: identity.id, org_id: identity.orgId, factory_project_id: identity.factoryProjectId },
      current => {
        if (current.status !== 'leased' || current.lease_owner !== identity.ownerId) return null;
        postponed = true;
        return {
          status: 'pending',
          attempts: Math.max(0, Number(current.attempts) - 1),
          available_at: availableAt,
          lease_owner: null,
          lease_expires_at: null,
          updated_at: now,
        };
      },
    );
    return postponed && row ? toDeferredDecision(row) : null;
  }

  async failDeferredDecision(input: FactoryDispatchFailureInput): Promise<FactoryDeferredDecisionRecord | null> {
    const row = await this.#failLease('factory_deferred_decisions', input);
    return row ? toDeferredDecision(row) : null;
  }

  /** Park a claimed effect for human approval; the dispatcher never claims `proposed` rows. */
  async proposeDeferredDecision(
    identity: FactoryLeaseIdentity,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    let proposed = false;
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      'factory_deferred_decisions',
      { id: identity.id, org_id: identity.orgId, factory_project_id: identity.factoryProjectId },
      current => {
        if (current.status !== 'leased' || current.lease_owner !== identity.ownerId) return null;
        proposed = true;
        return {
          status: 'proposed',
          // The claim that parked it spent no effect, so it costs no attempt.
          attempts: 0,
          lease_owner: null,
          lease_expires_at: null,
          updated_at: now,
        };
      },
    );
    return proposed && row ? toDeferredDecision(row) : null;
  }

  /**
   * Release an approved effect back to the dispatcher; only `proposed` rows are
   * approvable. Approval is a person taking the item on, so the item's autonomy
   * is armed in the same transaction — a crash cannot release the run while
   * leaving its follow-up work parked for re-approval.
   */
  async approveDeferredDecision(
    orgId: string,
    factoryProjectId: string,
    decisionId: string,
    now: Date,
    approvedBy?: string,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    return this.#withTransaction(async ops => {
      let settled = false;
      const row = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: decisionId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          if (current.status !== 'proposed') return null;
          settled = true;
          return {
            status: 'pending',
            attempts: 0,
            available_at: now,
            approved_at: now,
            approved_by: approvedBy ?? null,
            updated_at: now,
          };
        },
      );
      if (!settled || !row) return null;
      const record = toDeferredDecision(row);
      await ops.deleteMany('factory_attention_receipts', proposalReceiptFilter(orgId, factoryProjectId, decisionId));
      if (record.workItemId) {
        await this.#cards(ops, { transaction: true }).updateAtomic({ org_id: orgId, id: record.workItemId }, current =>
          current.autonomy_armed_at ? null : { autonomy_armed_at: now },
        );
      }
      return record;
    });
  }

  /** Retire a proposal nobody wants: `dismissed` is terminal, so the run never happens. */
  async dismissDeferredDecision(
    orgId: string,
    factoryProjectId: string,
    decisionId: string,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    return this.#settleProposedDecision(
      { orgId, factoryProjectId, decisionId },
      { status: 'dismissed', updated_at: now, completed_at: now },
    );
  }

  /**
   * Automatically retire proposed or failed work that a newer run or terminal
   * work-item state has overtaken. Human dismissal remains `dismissed`.
   */
  async supersedeDecisionsForWorkItem(input: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    role?: string;
    /** Idempotency keys of decisions to keep: what a move just queued for the card. */
    except?: readonly string[];
    supersededAt: Date;
  }): Promise<FactoryDeferredDecisionRecord[]> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_deferred_decisions', {
      org_id: input.orgId,
      factory_project_id: input.factoryProjectId,
      work_item_id: input.workItemId,
      status: { in: ['proposed', 'failed'] },
    });
    const superseded: FactoryDeferredDecisionRecord[] = [];
    for (const row of rows) {
      const decision = toDeferredDecision(row);
      if (input.role !== undefined && decision.decision.role !== input.role) continue;
      if (input.except?.includes(decision.idempotencyKey)) continue;
      const record =
        decision.status === 'proposed'
          ? await this.#settleProposedDecision(
              {
                orgId: input.orgId,
                factoryProjectId: input.factoryProjectId,
                decisionId: decision.id,
              },
              { status: 'superseded', updated_at: input.supersededAt, completed_at: input.supersededAt },
            )
          : await this.#supersedeFailedDecision({
              orgId: input.orgId,
              factoryProjectId: input.factoryProjectId,
              decisionId: decision.id,
              now: input.supersededAt,
            });
      if (record) superseded.push(record);
    }
    return superseded;
  }

  async #settleProposedDecision(
    { orgId, factoryProjectId, decisionId }: { orgId: string; factoryProjectId: string; decisionId: string },
    patch: Partial<GovernanceDbRow>,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    return this.#withTransaction(async ops => {
      let updated = false;
      const row = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: decisionId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          if (current.status !== 'proposed') return null;
          updated = true;
          return patch;
        },
      );
      if (!updated || !row) return null;
      await ops.deleteMany('factory_attention_receipts', proposalReceiptFilter(orgId, factoryProjectId, decisionId));
      return toDeferredDecision(row);
    });
  }

  async #supersedeFailedDecision({
    orgId,
    factoryProjectId,
    decisionId,
    now,
  }: {
    orgId: string;
    factoryProjectId: string;
    decisionId: string;
    now: Date;
  }): Promise<FactoryDeferredDecisionRecord | null> {
    return this.#withTransaction(async ops => {
      let resolved = false;
      const row = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: decisionId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          if (current.status !== 'failed') return null;
          resolved = true;
          return { status: 'superseded', updated_at: now };
        },
      );
      if (!resolved || !row) return null;
      await ops.deleteMany('factory_attention_receipts', {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        kind: 'automation-failed',
        source_id: decisionId,
        occurrence: Number(row.failure_occurrence ?? 0),
      });
      return toDeferredDecision(row);
    });
  }

  async supersedeTerminalDecisionsForWorkItem(input: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    supersededAt: Date;
  }): Promise<void> {
    await this.supersedeDecisionsForWorkItem(input);
  }

  /**
   * Factory used to hold a triaged non-bug in Triage until a person accepted it.
   * Triage now sends those cards back to Intake instead, so move the ones still
   * held there, once. A card with a live run, or one that changed under us, is
   * left alone. Returns the cards moved; a second run finds none.
   */
  async returnHeldTriageCards(): Promise<Card[]> {
    // A one-time migration of rows written when Work was the only board, so it reads Work's phase
    // keys (`triage`, `intake`) by name. Cards filed before boards were recorded carry no board;
    // outside pull requests they are Work cards.
    const held = (
      await this.#cards(this.#db, { transaction: false }).findMany({
        board: { in: [LEGACY_WORK_BOARD, null] },
        triage_type: { in: FACTORY_TRIAGE_TYPES.filter(type => type !== 'bug') },
        accepted_at: null,
      })
    )
      .map(toWorkItem)
      .filter(
        item =>
          item.stages.length === 1 &&
          item.stages[0] === LEGACY_TRIAGE_PHASE &&
          (item.board === LEGACY_WORK_BOARD || item.externalSource?.type !== 'pull-request'),
      );
    if (held.length === 0) return [];
    // A binding stays active after its run ends until the stale-binding sweep, so the triage
    // run that classified the card is still bound. Only a run started since the card last
    // changed can still be working on it.
    const startedAt = new Map<string, number>();
    for (const row of await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
      status: 'active',
      work_item_id: { in: held.map(item => item.id) },
    })) {
      const key = `${row.org_id}:${row.work_item_id}`;
      startedAt.set(key, Math.max(startedAt.get(key) ?? 0, new Date(row.created_at as string | Date).getTime()));
    }
    const moved: Card[] = [];
    for (const item of held) {
      if ((startedAt.get(`${item.orgId}:${item.id}`) ?? 0) >= item.updatedAt.getTime()) continue;
      // A governed transition leaves an audit row and disarms autonomy so the card
      // waits for a person; the identity makes a second replica's move a replay.
      const identity = `${HELD_CARD_SWEEP_ACTOR}:${item.id}:${item.revision}`;
      const committed = await this.commitTransition({
        orgId: item.orgId,
        factoryProjectId: item.factoryProjectId,
        workItemId: item.id,
        expectedRevision: item.revision,
        destinationStage: LEGACY_REST_PHASE,
        actorId: HELD_CARD_SWEEP_ACTOR,
        ingress: { identity, transitionId: identity },
        causalChain: [],
        evaluation: { outcome: 'accepted', decisions: [] },
        autonomy: 'disarm',
      });
      if (committed.status === 'committed' && committed.result.status === 'accepted' && committed.item) {
        moved.push(committed.item);
      }
    }
    return moved;
  }

  /** Requeue the same idempotent terminal effect; non-failed or non-retryable decisions are never rerun. */
  async retryDeferredDecision(
    orgId: string,
    factoryProjectId: string,
    decisionId: string,
    now: Date,
  ): Promise<FactoryDeferredDecisionRecord | null> {
    return this.#withTransaction(async ops => {
      let retried = false;
      const row = await ops.updateAtomic<GovernanceDbRow>(
        'factory_deferred_decisions',
        { id: decisionId, org_id: orgId, factory_project_id: factoryProjectId },
        current => {
          if (current.status !== 'failed') return null;
          const failureCode = isStoredFactoryDispatchFailureCode(current.failure_code) ? current.failure_code : null;
          if (!factoryDispatchFailureMetadata(failureCode).canRetry) return null;
          retried = true;
          return {
            status: 'retry',
            attempts: 0,
            delivery_generation: Number(current.delivery_generation ?? 0) + 1,
            available_at: now,
            lease_owner: null,
            lease_expires_at: null,
            last_error: null,
            failure_code: null,
            completed_at: null,
            updated_at: now,
          };
        },
      );
      if (!retried || !row) return null;
      await ops.deleteMany('factory_attention_receipts', {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        kind: 'automation-failed',
        source_id: decisionId,
        occurrence: Number(row.failure_occurrence ?? 0),
      });
      return toDeferredDecision(row);
    });
  }

  /** The binding an `agent:<bindingId>` actor names, active or revoked. Identifies; never authorizes. */
  async findRunBindingById(input: {
    orgId: string;
    factoryProjectId: string;
    id: string;
  }): Promise<FactoryRunBindingRecord | null> {
    // Actor ids are free text and the id column is a uuid on Postgres.
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.id)) return null;
    const row = await this.#db.findOne<GovernanceDbRow>('factory_run_bindings', {
      id: input.id,
      org_id: input.orgId,
      factory_project_id: input.factoryProjectId,
    });
    return row ? toBinding(row) : null;
  }

  /** The project's bindings with these ids, active or revoked. Identifies; never authorizes. */
  async listRunBindingsByIds(input: {
    orgId: string;
    factoryProjectId: string;
    ids: readonly string[];
  }): Promise<FactoryRunBindingRecord[]> {
    if (input.ids.length === 0) return [];
    return (
      await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
        id: { in: [...new Set(input.ids)] },
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
      })
    ).map(toBinding);
  }

  /** Resolve exact active agent authority; partial session matches never authorize. */
  async findActiveRunBinding(address: FactoryRunBindingAddress): Promise<FactoryRunBindingRecord | null> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_run_bindings', {
      org_id: address.orgId,
      factory_project_id: address.factoryProjectId,
      thread_id: address.threadId,
      resource_id: address.resourceId,
      session_id: address.sessionId,
      status: 'active',
    });
    return row ? toBinding(row) : null;
  }

  /**
   * Recover the active binding for a thread when session state lost
   * `factoryProjectId` (e.g. crash-resume recreated the session empty).
   * Ambiguous matches across factory projects never authorize.
   */
  async findActiveRunBindingByThread(input: {
    orgId: string;
    threadId: string;
    resourceId: string;
    sessionId: string;
    rejectAmbiguous?: boolean;
  }): Promise<FactoryRunBindingRecord | null> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
      org_id: input.orgId,
      thread_id: input.threadId,
      resource_id: input.resourceId,
      session_id: input.sessionId,
      status: 'active',
    });
    const projectCount = new Set(rows.map(row => row.factory_project_id)).size;
    if (projectCount > 1 && input.rejectAmbiguous)
      throw new Error('Factory session has ambiguous active run bindings.');
    if (projectCount !== 1) return null;
    const row = rows.sort((left, right) => right.created_at.getTime() - left.created_at.getTime())[0];
    return row ? toBinding(row) : null;
  }

  /** Historical thread membership for model/billing policy only; never grants active agent authority. */
  async findRunBindingByThread(input: {
    orgId: string;
    threadId: string;
    resourceId: string;
    sessionId: string;
    rejectAmbiguous?: boolean;
  }): Promise<FactoryRunBindingRecord | null> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
      org_id: input.orgId,
      thread_id: input.threadId,
      resource_id: input.resourceId,
      session_id: input.sessionId,
    });
    const projectCount = new Set(rows.map(row => row.factory_project_id)).size;
    if (projectCount > 1 && input.rejectAmbiguous) throw new Error('Factory session has ambiguous run bindings.');
    if (projectCount !== 1) return null;
    const row = rows.sort((left, right) => right.created_at.getTime() - left.created_at.getTime())[0];
    return row ? toBinding(row) : null;
  }

  /**
   * The active binding a Factory session is serving, keyed by the session
   * alone so it resolves before the session has a live thread (e.g. when the
   * dispatcher builds the workspace for a kickoff). Ambiguous matches never
   * authorize.
   */
  async findActiveRunBindingForSession(input: {
    orgId: string;
    factoryProjectId: string;
    sessionId: string;
  }): Promise<FactoryRunBindingRecord | null> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
      org_id: input.orgId,
      factory_project_id: input.factoryProjectId,
      session_id: input.sessionId,
      status: 'active',
    });
    if (rows.length !== 1) return null;
    return toBinding(rows[0]!);
  }

  /** Whether this session was ever bound to a run, on any thread and whether or not the binding was revoked. */
  async hasRunBindingForSession(input: {
    orgId: string;
    factoryProjectId: string;
    sessionId: string;
  }): Promise<boolean> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_run_bindings', {
      org_id: input.orgId,
      factory_project_id: input.factoryProjectId,
      session_id: input.sessionId,
    });
    return row !== null;
  }

  /** Every binding a session ever held, revoked ones included, oldest first; never grants agent authority. */
  async listRunBindingsForSession(input: { orgId: string; sessionId: string }): Promise<FactoryRunBindingRecord[]> {
    return (
      await this.#db.findMany<GovernanceDbRow>(
        'factory_run_bindings',
        { org_id: input.orgId, session_id: input.sessionId },
        { orderBy: [['created_at', 'asc']] },
      )
    ).map(toBinding);
  }

  /** Resolve exact bound-session state for processor awareness; ambiguous cross-tenant matches return null. */
  async findRunBindingBySession(address: FactoryRunBindingSessionAddress): Promise<FactoryRunBindingRecord | null> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
      factory_project_id: address.factoryProjectId,
      thread_id: address.threadId,
      resource_id: address.resourceId,
      session_id: address.sessionId,
    });
    if (new Set(rows.map(row => row.org_id)).size !== 1) return null;
    const row = rows.sort((left, right) => {
      if (left.status === 'active' && right.status !== 'active') return -1;
      if (right.status === 'active' && left.status !== 'active') return 1;
      return right.created_at.getTime() - left.created_at.getTime();
    })[0];
    return row ? toBinding(row) : null;
  }

  /** Revoke one exact tenant-scoped binding. */
  async revokeRunBinding(input: RevokeFactoryRunBindingInput): Promise<FactoryRunBindingRecord | null> {
    let revoked = false;
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      'factory_run_bindings',
      { id: input.bindingId, org_id: input.orgId, factory_project_id: input.factoryProjectId },
      current => {
        if (current.status !== 'active') return null;
        revoked = true;
        return { status: 'revoked', revoked_at: input.revokedAt };
      },
    );
    return revoked && row ? toBinding(row) : null;
  }

  /**
   * Revoke every active binding for one work item (all roles). Called from
   * terminal-stage cleanup so completed items stop paying the reconcile walk.
   * Returns the number of bindings revoked.
   */
  async revokeRunBindingsForWorkItem(input: RevokeFactoryRunBindingsForWorkItemInput): Promise<number> {
    return this.#db.updateMany(
      'factory_run_bindings',
      {
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
        work_item_id: input.workItemId,
        status: 'active',
      },
      { status: 'revoked', revoked_at: input.revokedAt },
    );
  }

  /**
   * A client asked to stop the session's run on purpose. Stored, not held in memory: the dispatcher
   * watching that run can be on another replica. Scoped to the caller's org, since the access guard
   * lets through a session id it has no row for.
   */
  async requestRunBindingStop(input: { orgId: string; sessionId: string; at: Date }): Promise<void> {
    await this.#db.updateMany(
      'factory_run_bindings',
      { org_id: input.orgId, session_id: input.sessionId, status: 'active' },
      { stop_requested_at: input.at },
    );
  }

  /** Before each kickoff: a stop requested earlier, even with nothing running, is not about the run it starts. */
  async clearRunBindingStopRequest(input: { orgId: string; bindingId: string }): Promise<void> {
    await this.#db.updateMany(
      'factory_run_bindings',
      { id: input.bindingId, org_id: input.orgId },
      { stop_requested_at: null },
    );
  }

  async runBindingStopRequested(input: { orgId: string; bindingId: string }): Promise<boolean> {
    const row = await this.#db.findOne<GovernanceDbRow>('factory_run_bindings', {
      id: input.bindingId,
      org_id: input.orgId,
    });
    return row?.stop_requested_at != null;
  }

  /**
   * Revoke leaked/legacy active bindings: older than `olderThan` (unless
   * `keep` vouches for them), or whose work item is gone, malformed, or
   * already terminal. Terminal-stage cleanup handles bindings go-forward; this
   * sweep drains anything that slipped past it. Returns the number of bindings revoked.
   */
  async revokeStaleRunBindings(input: RevokeStaleFactoryRunBindingsInput): Promise<number> {
    const bindings = await this.listActiveRunBindings();
    const itemCache = new Map<string, Card | null>();
    let revoked = 0;
    for (const binding of bindings) {
      let stale = binding.createdAt.getTime() < input.olderThan.getTime() && !(await input.keep?.(binding));
      if (!stale) {
        const key = `${binding.orgId}:${binding.workItemId}`;
        let item = itemCache.get(key);
        if (item === undefined) {
          try {
            item = await this.get({ orgId: binding.orgId, id: binding.workItemId });
          } catch (error) {
            // One unreadable card must not end the sweep for every binding after it.
            // Nothing is known about this card, so its binding stays for the next sweep.
            console.error(
              `[factory] stale-binding sweep could not read card ${binding.workItemId}`,
              error instanceof Error ? error.message : error,
            );
            continue;
          }
          itemCache.set(key, item);
        }
        // Terminal-ness comes from the installed board via the host-wired
        // predicate; an unknown board or phase is never treated as finished.
        stale =
          !item ||
          item.stages.length !== 1 ||
          this.#isTerminal(item) ||
          item.factoryProjectId !== binding.factoryProjectId;
      }
      if (!stale) continue;
      const result = await this.revokeRunBinding({
        orgId: binding.orgId,
        factoryProjectId: binding.factoryProjectId,
        bindingId: binding.id,
        revokedAt: input.now,
      });
      if (result) {
        revoked += 1;
        input.onRevoked?.(binding);
      }
    }
    return revoked;
  }

  /** Enumerate active bindings for the server-owned restart reconciler. */
  async listActiveRunBindings(): Promise<FactoryRunBindingRecord[]> {
    return (await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', { status: 'active' })).map(toBinding);
  }

  /**
   * The work items a session was ever bound to run, revoked bindings included.
   * `null` stands for a bound item that no longer loads. Empty when the session
   * never ran a work item.
   */
  async listRunBoundItems(sessionId: string): Promise<(Card | null)[]> {
    const rows = await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', { session_id: sessionId });
    const keys = new Map(rows.map(row => [`${row.org_id}:${row.work_item_id}`, row]));
    return Promise.all(
      [...keys.values()].map(row => this.get({ orgId: String(row.org_id), id: String(row.work_item_id) })),
    );
  }

  /**
   * Move a session's bindings from the legacy `resourceId = sessionId` onto
   * `resourceId`. Only rows still on the session id change, so a rerun is a no-op.
   */
  async moveRunBindingsToResource(input: { sessionId: string; resourceId: string }): Promise<number> {
    return this.#db.updateMany(
      'factory_run_bindings',
      { session_id: input.sessionId, resource_id: input.sessionId },
      { resource_id: input.resourceId },
    );
  }

  /** List binding history, optionally narrowed to one or some work items. */
  async listRunBindings(
    orgId: string,
    factoryProjectId: string,
    workItemId?: string | string[],
  ): Promise<FactoryRunBindingRecord[]> {
    if (Array.isArray(workItemId) && workItemId.length === 0) return [];
    return (
      await this.#db.findMany<GovernanceDbRow>(
        'factory_run_bindings',
        {
          org_id: orgId,
          factory_project_id: factoryProjectId,
          ...(workItemId ? { work_item_id: Array.isArray(workItemId) ? { in: workItemId } : workItemId } : {}),
        },
        { orderBy: [['created_at', 'asc']] },
      )
    ).map(toBinding);
  }

  async listPendingStarts(
    orgId: string,
    factoryProjectId: string,
    filter: {
      statuses?: readonly FactoryPendingStartRecord['status'][];
      /** Only the kickoffs of this run binding (indexed). */
      bindingId?: string;
      /** Only the kickoff with this key (unique per project). */
      kickoffKey?: string;
    } = {},
  ): Promise<FactoryPendingStartRecord[]> {
    return (
      await this.#db.findMany<GovernanceDbRow>(
        'factory_pending_starts',
        {
          org_id: orgId,
          factory_project_id: factoryProjectId,
          ...(filter.statuses ? { status: { in: [...filter.statuses] } } : {}),
          ...(filter.bindingId !== undefined ? { binding_id: filter.bindingId } : {}),
          ...(filter.kickoffKey !== undefined ? { kickoff_key: filter.kickoffKey } : {}),
        },
        { orderBy: [['created_at', 'asc']] },
      )
    ).map(toPendingStart);
  }

  /**
   * The kickoffs that start a run on a project's active bindings, oldest first: queued, leased,
   * waiting to retry, or handed to a host (`sent`, or legacy `running`). Read from the active
   * bindings, so settled kickoffs of cards that moved on cost nothing however many a project has.
   */
  async listOpenKickoffs(
    orgId: string,
    factoryProjectId: string,
  ): Promise<{ record: FactoryPendingStartRecord; binding: FactoryRunBindingRecord }[]> {
    const bindings = new Map(
      (
        await this.#db.findMany<GovernanceDbRow>('factory_run_bindings', {
          org_id: orgId,
          factory_project_id: factoryProjectId,
          status: 'active',
        })
      ).map(row => {
        const binding = toBinding(row);
        return [binding.id, binding] as const;
      }),
    );
    if (bindings.size === 0) return [];
    return (
      await this.#db.findMany<GovernanceDbRow>(
        'factory_pending_starts',
        {
          binding_id: { in: [...bindings.keys()] },
          org_id: orgId,
          factory_project_id: factoryProjectId,
          status: { in: ['pending', 'retry', 'leased', 'sent', 'running'] },
        },
        { orderBy: [['created_at', 'asc']] },
      )
    ).flatMap(row => {
      const record = toPendingStart(row);
      const binding = bindings.get(record.bindingId);
      return record.message !== null && binding ? [{ record, binding }] : [];
    });
  }

  async claimPendingStarts(input: FactoryLeaseClaimInput): Promise<FactoryPendingStartRecord[]> {
    return this.#claimLeases('factory_pending_starts', input, toPendingStart);
  }

  async renewPendingStartLease(identity: FactoryLeaseIdentity, leaseExpiresAt: Date): Promise<boolean> {
    return this.#renewLease('factory_pending_starts', identity, leaseExpiresAt);
  }

  async completePendingStart(identity: FactoryLeaseIdentity, now: Date): Promise<FactoryPendingStartRecord | null> {
    const row = await this.#completeLease('factory_pending_starts', identity, now);
    return row ? toPendingStart(row) : null;
  }

  async failPendingStart(input: FactoryDispatchFailureInput): Promise<FactoryPendingStartRecord | null> {
    const row = await this.#failLease('factory_pending_starts', input);
    return row ? toPendingStart(row) : null;
  }

  /**
   * Opens a kickoff again, to start at `availableAt`, once the run attempt `attempt` started failed
   * and the card's board run decided it runs again. Only that attempt's kickoff is opened, sent or
   * still leased (a run can end before its start is settled), and only while its binding is active:
   * a repeated or late report, or one for a card that moved on, opens nothing and answers `null`.
   * A `running` kickoff, left by a host that kept starts open until it reported their run's end, is
   * opened like a sent one.
   */
  async reopenPendingStart(input: {
    orgId: string;
    factoryProjectId: string;
    bindingId: string;
    attempt: number;
    availableAt: Date;
    now: Date;
  }): Promise<FactoryPendingStartRecord | null> {
    return this.#withTransaction(async ops => {
      // Read under the binding's row lock (held to commit on Postgres): a seat given up meanwhile
      // waits for this write, or this one sees it revoked, so no revoked seat's kickoff reopens.
      let active = false;
      await ops.updateAtomic<GovernanceDbRow>(
        'factory_run_bindings',
        { id: input.bindingId, org_id: input.orgId, factory_project_id: input.factoryProjectId },
        current => {
          active = current.status === 'active';
          return null;
        },
      );
      if (!active) return null;
      const pending = await ops.findOne<GovernanceDbRow>('factory_pending_starts', {
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
        binding_id: input.bindingId,
      });
      if (!pending) return null;
      let reopened = false;
      const row = await ops.updateAtomic<GovernanceDbRow>(
        'factory_pending_starts',
        { id: pending.id, org_id: input.orgId, factory_project_id: input.factoryProjectId },
        current => {
          if (current.status !== 'sent' && current.status !== 'running' && current.status !== 'leased') return null;
          if (current.attempts !== input.attempt) return null;
          reopened = true;
          return {
            status: 'retry',
            lease_owner: null,
            lease_expires_at: null,
            available_at: input.availableAt,
            updated_at: input.now,
          };
        },
      );
      return reopened && row ? toPendingStart(row) : null;
    });
  }

  async prepareRunStart(input: PrepareFactoryRunStartInput): Promise<PrepareFactoryRunStartResult> {
    const prepare = () =>
      this.#withTransaction(async ops => {
        if (input.expectedBindingId) {
          const workItemId = input.workItem.id;
          if (!workItemId) throw new FactoryRunBindingSupersededError();
          const expected = await ops.findOne<GovernanceDbRow>('factory_run_bindings', {
            id: input.expectedBindingId,
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            work_item_id: workItemId,
            role: input.role,
            status: 'active',
          });
          if (!expected) throw new FactoryRunBindingSupersededError();
        }
        const prior = await ops.findOne<GovernanceDbRow>('factory_pending_starts', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          kickoff_key: input.kickoffKey,
        });
        if (prior) {
          const bindingRow = await ops.findOne<GovernanceDbRow>('factory_run_bindings', {
            id: String(prior.binding_id),
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
          });
          const itemRow =
            bindingRow &&
            (await this.#cards(ops, { transaction: true }).findOne({
              id: String(bindingRow.work_item_id),
              org_id: input.orgId,
              factory_project_id: input.factoryProjectId,
            }));
          // Replay only a still-live binding. A prior pending row whose binding
          // was revoked (abort → stage re-entry) or whose state is gone is a
          // dead-run artifact: discard it and mint a fresh binding below. The
          // unique kickoff_key index requires removing the stale row before
          // re-inserting.
          if (bindingRow && itemRow && bindingRow.status === 'active') {
            return {
              item: toRow(itemRow),
              binding: toBinding(bindingRow),
              pendingStart: toPendingStart(prior),
              replayed: true,
            };
          }
          await ops.deleteMany('factory_pending_starts', {
            id: prior.id,
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
          });
        }
        const now = new Date();
        const create = input.workItem.input;
        let row = input.workItem.id
          ? await this.#cards(ops, { transaction: true }).findOne({
              id: input.workItem.id,
              org_id: input.orgId,
              factory_project_id: input.factoryProjectId,
            })
          : externalSourceKey(create.externalSource)
            ? await this.#cards(ops, { transaction: true }).findOne({
                org_id: input.orgId,
                factory_project_id: input.factoryProjectId,
                source_key: externalSourceKey(create.externalSource),
              })
            : null;
        let item: Card;
        if (row) {
          row = await this.#cards(ops, { transaction: true }).updateAtomic({ id: row.id }, current => {
            // Stamp only the starting role — `applyUpdate` merges sessions, so
            // other roles keep their own session and `startedBy` (#22254).
            // The binding below shares this clock, so a run started on an existing card
            // is never older than the card's last change.
            return applyUpdate({
              current,
              userId: input.userId,
              input: { sessions: { [input.role]: input.session } },
              now,
            });
          });
          item = toRow(row!);
        } else {
          if (create.parentWorkItemId) await this.#copyLegacyParent(ops, input.orgId, create.parentWorkItemId);
          if (create.parentWorkItemId)
            validateParentRelation(
              (
                await this.#cards(ops, { transaction: true }).findMany({
                  org_id: input.orgId,
                  factory_project_id: input.factoryProjectId,
                })
              ).map(toRow),
              undefined,
              create.parentWorkItemId,
            );
          row = await this.#cards(ops, { transaction: true }).insertOne({
            org_id: input.orgId,
            created_by: input.userId,
            factory_project_id: input.factoryProjectId,
            board: create.board ?? null,
            external_source: create.externalSource ?? null,
            source_key: externalSourceKey(create.externalSource),
            parent_work_item_id: create.parentWorkItemId ?? null,
            title: create.title,
            description: create.description ?? null,
            stages: create.stages ?? [],
            stage_history: applyStageTransition([], [], create.stages ?? [], input.userId, now),
            sessions: stampSessions({ [input.role]: input.session }, input.userId),
            metadata: create.metadata ?? null,
            revision: 1,
            created_at: now,
            updated_at: now,
          });
          item = toRow(row);
        }
        await ops.updateMany(
          'factory_run_bindings',
          {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            thread_id: input.session.threadId,
            resource_id: input.resourceId,
            session_id: input.session.sessionId,
            status: 'active',
          },
          { status: 'revoked', revoked_at: now },
        );
        await ops.updateMany(
          'factory_run_bindings',
          {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            work_item_id: item.id,
            role: input.role,
            status: 'active',
          },
          { status: 'revoked', revoked_at: now },
        );
        // A role continuing in an earlier role's session (e.g. build after plan)
        // may open a new thread; the earlier role's agent must stop acting.
        await ops.updateMany(
          'factory_run_bindings',
          {
            org_id: input.orgId,
            factory_project_id: input.factoryProjectId,
            work_item_id: item.id,
            session_id: input.session.sessionId,
            status: 'active',
          },
          { status: 'revoked', revoked_at: now },
        );
        const bindingRow = await ops.insertOne<GovernanceDbRow>('factory_run_bindings', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          work_item_id: item.id,
          role: input.role,
          thread_id: input.session.threadId,
          resource_id: input.resourceId,
          session_id: input.session.sessionId,
          branch: input.session.branch,
          status: 'active',
          created_at: now,
          revoked_at: null,
        });
        const pendingRow = await ops.insertOne<GovernanceDbRow>('factory_pending_starts', {
          org_id: input.orgId,
          factory_project_id: input.factoryProjectId,
          binding_id: bindingRow.id,
          kickoff_key: input.kickoffKey,
          message: input.kickoffMessage,
          status: 'pending',
          attempts: 0,
          available_at: now,
          lease_owner: null,
          lease_expires_at: null,
          created_at: now,
          updated_at: now,
        });
        return { item, binding: toBinding(bindingRow), pendingStart: toPendingStart(pendingRow), replayed: false };
      });
    // A losing preparer can hit two distinct unique violations back to back:
    // first on the work item's `source_key`, then on the pending start's
    // `kickoff_key` (when the winner commits its pending row between our
    // attempts). Each retry re-reads, so one extra attempt converges on replay.
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await prepare();
      } catch (error) {
        if (!(error instanceof UniqueViolationError)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async markPendingStart(bindingId: string, status: 'sent' | 'failed'): Promise<FactoryPendingStartRecord | null> {
    const row = await this.#db.updateAtomic<GovernanceDbRow>(
      'factory_pending_starts',
      { binding_id: bindingId },
      () => ({ status, updated_at: new Date() }),
    );
    return row ? toPendingStart(row) : null;
  }

  /**
   * Create a work item, reusing the existing record when `sourceKey` already
   * has one for the project (acting twice on the same issue must not duplicate
   * the card). On reuse the provided stages replace the current ones (with the
   * transition recorded in history) and sessions/metadata are merged in. The
   * result discriminates insert from reuse so callers can audit the actual
   * outcome.
   */
  async upsert(params: {
    orgId: string;
    userId: string;
    factoryProjectId: string;
    input: CreateWorkItemInput;
    reuseMode?: 'update' | 'preserve' | 'non-stage';
  }): Promise<UpsertWorkItemResult> {
    const run = (ops: FactoryStorageOps) => this.#upsert(params, ops);
    const execute = () =>
      params.input.parentWorkItemId
        ? this.#withProjectRelationTransaction(params.orgId, params.factoryProjectId, run)
        : this.#withTransaction(run);
    try {
      return await execute();
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      // Another writer filed the same source key first; the retry reuses its card.
      return execute();
    }
  }

  async #upsert(
    {
      orgId,
      userId,
      factoryProjectId,
      input,
      reuseMode = 'update',
    }: {
      orgId: string;
      userId: string;
      factoryProjectId: string;
      input: CreateWorkItemInput;
      reuseMode?: 'update' | 'preserve' | 'non-stage';
    },
    ops: FactoryStorageOps,
  ): Promise<UpsertWorkItemResult> {
    const key = externalSourceKey(input.externalSource);
    const reuse = async (): Promise<UpsertWorkItemResult | null> => {
      if (!key) return null;
      const existing = await this.#cards(ops, { transaction: true }).findOne({
        org_id: orgId,
        factory_project_id: factoryProjectId,
        source_key: key,
      });
      if (!existing) return null;
      if (reuseMode === 'preserve') {
        return { created: false, item: toWorkItem(existing), previous: priorState(existing) };
      }

      let previous = emptyPrior();
      const updated = await this.#cards(ops, { transaction: true }).updateAtomic(
        { org_id: orgId, factory_project_id: factoryProjectId, source_key: key },
        async current => {
          previous = priorState(current);
          const fullPatch = input.parentWorkItemId === null ? { ...input, parentWorkItemId: undefined } : input;
          const patch: UpdateWorkItemInput =
            reuseMode === 'non-stage'
              ? {
                  title: input.title,
                  description: input.description,
                  parentWorkItemId: input.parentWorkItemId ?? undefined,
                  metadata: input.metadata,
                }
              : fullPatch;
          if (patch.parentWorkItemId !== undefined) {
            await this.#copyLegacyParent(ops, orgId, patch.parentWorkItemId);
            validateParentRelation(
              await this.#listWithOps(ops, orgId, factoryProjectId),
              current.id,
              patch.parentWorkItemId,
            );
          }
          return {
            board: reuseMode === 'non-stage' ? current.board : (input.board ?? current.board ?? null),
            external_source: input.externalSource ?? null,
            ...applyUpdate({ current, userId, input: patch }),
          };
        },
        // The card is handed to this second caller, so a concurrent creator's guarded rollback
        // must see the reuse; pending rules keep their revision.
        { touch: reuseMode === 'non-stage' },
      );
      return updated ? { item: toWorkItem(updated), created: false, previous } : null;
    };

    const reused = await reuse();
    if (reused) return reused;

    const now = new Date();
    // Legacy writers omit stages; they only ever filed onto the default board's resting phase.
    const stages = input.stages ?? [LEGACY_REST_PHASE];
    if (input.parentWorkItemId != null) {
      await this.#copyLegacyParent(ops, orgId, input.parentWorkItemId);
      validateParentRelation(
        await this.#listWithOps(ops, orgId, factoryProjectId),
        undefined,
        input.parentWorkItemId,
        input.maxChildren,
      );
    }
    const row = await this.#cards(ops, { transaction: true }).insertOne({
      org_id: orgId,
      factory_project_id: factoryProjectId,
      board: input.board ?? null,
      external_source: input.externalSource ?? null,
      source_key: key,
      parent_work_item_id: input.parentWorkItemId ?? null,
      title: input.title,
      description: input.description ?? null,
      stages,
      stage_history: stages.map(stage => ({ stage, enteredAt: now.toISOString(), by: userId })),
      sessions: stampSessions(input.sessions ?? {}, userId),
      metadata: input.metadata ?? null,
      revision: 1,
      created_by: userId,
      created_at: now,
      updated_at: now,
    });
    return { item: toWorkItem(row), created: true, previous: emptyPrior() };
  }

  async setParentWorkItemIfMissing({
    orgId,
    id,
    userId,
    parentWorkItemId,
  }: {
    orgId: string;
    id: string;
    userId: string;
    parentWorkItemId: string;
  }): Promise<Card | null> {
    const candidate = await this.#cards(this.#db, { transaction: false }).findOne({ org_id: orgId, id });
    if (!candidate) return null;

    return this.#withProjectRelationTransaction(orgId, candidate.factory_project_id, async ops => {
      const row = await this.#cards(ops, { transaction: true }).updateAtomic({ org_id: orgId, id }, async current => {
        if (current.parent_work_item_id !== null) return current;
        await this.#copyLegacyParent(ops, orgId, parentWorkItemId);
        validateParentRelation(
          await this.#listWithOps(ops, orgId, current.factory_project_id),
          current.id,
          parentWorkItemId,
        );
        return applyUpdate({ current, userId, input: { parentWorkItemId } });
      });
      return row ? toWorkItem(row) : null;
    });
  }

  /** Locks the parent of the card being moved, without changing it. Always taken before the card's own lock. */
  async #lockParent(
    ops: FactoryStorageOps,
    {
      orgId,
      factoryProjectId,
      workItemId,
    }: Pick<CommitFactoryTransitionInput, 'orgId' | 'factoryProjectId' | 'workItemId'>,
  ): Promise<Card | null> {
    const cards = this.#cards(ops, { transaction: true });
    const scope = { org_id: orgId, factory_project_id: factoryProjectId };
    const child = await cards.findOne({ id: workItemId, ...scope });
    if (!child?.parent_work_item_id) return null;
    let parent: Card | null = null;
    await cards.updateAtomic({ id: child.parent_work_item_id, ...scope }, row => {
      parent = toRow(row);
      return null;
    });
    return parent;
  }

  /** The cards a move sends back to work: a waiting parent, or the card itself when a child finished while it was busy. */
  async #resumesOnChild(ops: FactoryStorageOps, family: TransitionFamily, item: Card, parent: Card | null) {
    const parentTo = parent ? family.resumeOnChild(parent) : undefined;
    if (parent && parentTo) return [{ card: parent, to: parentTo }];
    const to = family.resumeOnChild(item);
    if (!to) return [];
    const since = item.stageHistory.filter(entry => entry.stage === to.stage).at(-1)?.enteredAt;
    if (since === undefined) return [];
    const children = await this.#cards(ops, { transaction: true }).findMany({
      org_id: item.orgId,
      factory_project_id: item.factoryProjectId,
      parent_work_item_id: item.id,
    });
    const finishedSince = children.map(toRow).some(child => {
      const enteredAt = child.stageHistory.at(-1)?.enteredAt;
      return family.isFinished(child) && enteredAt !== undefined && Date.parse(enteredAt) >= Date.parse(since);
    });
    return finishedSince ? [{ card: item, to }] : [];
  }

  async #lockActiveBinding(ops: FactoryStorageOps, item: Card, bindingId: string) {
    // Lock the binding in the same transaction as the card mutation, without changing it.
    let active = false;
    await ops.updateAtomic(
      'factory_run_bindings',
      {
        id: bindingId,
        org_id: item.orgId,
        factory_project_id: item.factoryProjectId,
        work_item_id: item.id,
        status: 'active',
      },
      () => {
        active = true;
        return null;
      },
    );
    return active;
  }

  async update({
    orgId,
    id,
    userId,
    patch,
    expectedRevision,
    expectedBoard,
    activeBindingId,
    check,
  }: {
    orgId: string;
    id: string;
    userId: string;
    patch: UpdateWorkItemInput;
    expectedRevision?: number;
    expectedBoard?: string | null;
    activeBindingId?: string;
    /**
     * Runs on the card as locked for the write, sources included; throw to refuse it. Source syncs
     * lock the card first, so what it reads can't change before the write lands.
     */
    check?: (item: Card) => void;
  }): Promise<{ item: Card; previous: WorkItemPriorState } | null> {
    const run = async (ops: FactoryStorageOps) => {
      let previous = emptyPrior();
      const row = await this.#cards(ops, { transaction: true }).updateAtomic({ org_id: orgId, id }, async current => {
        previous = priorState(current);
        if (expectedBoard !== undefined && current.board !== expectedBoard) {
          throw new WorkItemUpdateConflictError('board');
        }
        if (expectedRevision !== undefined && current.revision !== expectedRevision) {
          throw new WorkItemUpdateConflictError('revision');
        }
        const item = toWorkItem(current);
        if (activeBindingId && !(await this.#lockActiveBinding(ops, item, activeBindingId))) {
          throw new FactoryRunBindingRevokedError();
        }
        check?.(item);
        if (patch.parentWorkItemId !== undefined) {
          await this.#copyLegacyParent(ops, orgId, patch.parentWorkItemId);
          validateParentRelation(
            await this.#listWithOps(ops, orgId, current.factory_project_id),
            current.id,
            patch.parentWorkItemId,
            patch.maxChildren,
          );
        }
        return applyUpdate({ current, userId, input: patch });
      });
      return row ? { item: toWorkItem(row), previous } : null;
    };

    if (patch.parentWorkItemId === undefined) return this.#withTransaction(run);
    const candidate = await this.#cards(this.#db, { transaction: false }).findOne({ org_id: orgId, id });
    if (!candidate) return null;
    return this.#withProjectRelationTransaction(orgId, candidate.factory_project_id, run);
  }

  /**
   * Drop the governance rows that materialized a source key so a deleted work item
   * is not resurrected by the prior-ingress replay path on the next intake poll.
   */
  async #purgeRuleState(
    ops: FactoryStorageOps,
    { orgId, factoryProjectId, sourceKeys }: { orgId: string; factoryProjectId: string; sourceKeys: string[] },
  ): Promise<void> {
    const keys = [...new Set(sourceKeys)];
    const decisions = await ops.findMany<GovernanceDbRow>('factory_deferred_decisions', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      source_key: { in: keys },
    });
    if (decisions.length === 0) return;

    const evaluationIds = [...new Set(decisions.map(decision => String(decision.evaluation_id)))];
    const ingressIds = new Set<string>();
    for (const evaluationId of evaluationIds) {
      const evaluation = await ops.findOne<GovernanceDbRow>('factory_rule_evaluations', { id: evaluationId });
      if (evaluation) ingressIds.add(String(evaluation.ingress_id));
    }

    const decisionIds = decisions.map(decision => decision.id);
    for (let index = 0; index < decisionIds.length; index += ATTENTION_RECEIPT_QUERY_BATCH_SIZE) {
      await ops.deleteMany('factory_attention_receipts', {
        org_id: orgId,
        factory_project_id: factoryProjectId,
        kind: 'automation-failed',
        source_id: { in: decisionIds.slice(index, index + ATTENTION_RECEIPT_QUERY_BATCH_SIZE) },
      });
    }

    await ops.deleteMany('factory_deferred_decisions', {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      source_key: { in: keys },
    });
    for (const evaluationId of evaluationIds) {
      await ops.deleteMany('factory_rule_evaluations', { id: evaluationId });
    }
    for (const ingressId of ingressIds) {
      const remaining = await ops.findMany<GovernanceDbRow>('factory_rule_evaluations', { ingress_id: ingressId });
      if (remaining.length === 0) await ops.deleteMany('factory_rule_ingress', { id: ingressId });
    }
  }

  /**
   * Make a session follow a work item. Idempotent: following again keeps the
   * first subscription, including its reason (filing beats a later subscribe).
   */
  async subscribeToWorkItem(input: SubscribeToWorkItemInput): Promise<WorkItemSubscription> {
    // Subscriptions never change the board, so they skip the board-version bump.
    const ops = super.ops;
    const where = { work_item_id: input.workItemId, session_id: input.sessionId };
    const existing = await ops.findOne<WorkItemSubscriptionDbRow>(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, where);
    if (existing) return toWorkItemSubscription(existing);
    try {
      const row = await ops.insertOne<WorkItemSubscriptionDbRow>(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, {
        org_id: input.orgId,
        factory_project_id: input.factoryProjectId,
        work_item_id: input.workItemId,
        session_id: input.sessionId,
        thread_id: input.threadId,
        resource_id: input.resourceId,
        user_id: input.userId,
        reason: input.reason,
        created_at: new Date(),
      });
      this.projectSubscriptions.announce({ orgId: row.org_id, factoryProjectId: row.factory_project_id });
      return toWorkItemSubscription(row);
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      const raced = await ops.findOne<WorkItemSubscriptionDbRow>(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, where);
      if (!raced) throw error;
      return toWorkItemSubscription(raced);
    }
  }

  /** Stop a session following a work item. Returns whether it was following. */
  async unsubscribeFromWorkItem({
    orgId,
    factoryProjectId,
    workItemId,
    sessionId,
  }: {
    orgId: string;
    factoryProjectId: string;
    workItemId: string;
    sessionId: string;
  }): Promise<boolean> {
    const deleted = await super.ops.deleteMany(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, {
      org_id: orgId,
      factory_project_id: factoryProjectId,
      work_item_id: workItemId,
      session_id: sessionId,
    });
    if (deleted > 0) this.projectSubscriptions.announce({ orgId, factoryProjectId });
    return deleted > 0;
  }

  /** The sessions following a work item, earliest first. */
  async listWorkItemSubscribers({
    orgId,
    workItemId,
  }: {
    orgId: string;
    workItemId: string;
  }): Promise<WorkItemSubscription[]> {
    const rows = await super.ops.findMany<WorkItemSubscriptionDbRow>(
      FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name,
      { org_id: orgId, work_item_id: workItemId },
      {
        orderBy: [
          ['created_at', 'asc'],
          ['id', 'asc'],
        ],
      },
    );
    return rows.map(toWorkItemSubscription);
  }

  /** Every follow link in a Factory, earliest first: which session follows which work item. */
  async listProjectSubscriptions({
    orgId,
    factoryProjectId,
  }: {
    orgId: string;
    factoryProjectId: string;
  }): Promise<readonly WorkItemSubscription[]> {
    const ops = super.ops;
    const where = { org_id: orgId, factory_project_id: factoryProjectId };
    return this.projectSubscriptions.read({ orgId, factoryProjectId }, async () =>
      (
        await ops.findMany<WorkItemSubscriptionDbRow>(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, where, {
          orderBy: [
            ['created_at', 'asc'],
            ['id', 'asc'],
          ],
        })
      ).map(toWorkItemSubscription),
    );
  }

  /** The work items one session follows in a Factory, earliest first. */
  async listSessionSubscriptions({
    orgId,
    factoryProjectId,
    sessionId,
  }: {
    orgId: string;
    factoryProjectId: string;
    sessionId: string;
  }): Promise<WorkItemSubscription[]> {
    const rows = await super.ops.findMany<WorkItemSubscriptionDbRow>(
      FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name,
      { org_id: orgId, factory_project_id: factoryProjectId, session_id: sessionId },
      {
        orderBy: [
          ['created_at', 'asc'],
          ['id', 'asc'],
        ],
      },
    );
    return rows.map(toWorkItemSubscription);
  }

  async delete({
    orgId,
    id,
    purgeRuleState = true,
    expectedRevision,
    expectedUpdatedAt,
  }: {
    orgId: string;
    id: string;
    purgeRuleState?: boolean;
    /** Deletes only while the card is still at this revision; returns `null` and keeps it otherwise. */
    expectedRevision?: number;
    /** Likewise for the card's `updatedAt`, which a reuse of a sourced card moves without a new revision. */
    expectedUpdatedAt?: Date;
  }): Promise<Card | null> {
    const where = {
      org_id: orgId,
      id,
      ...(expectedRevision === undefined ? {} : { revision: expectedRevision }),
      ...(expectedUpdatedAt === undefined ? {} : { updated_at: expectedUpdatedAt }),
    };
    const candidate = await this.#cards(this.#db, { transaction: false }).findOne(where);
    if (!candidate) return null;

    let unfollowed = false;
    const card = await this.#withProjectRelationTransaction(orgId, candidate.factory_project_id, async ops => {
      unfollowed = false;
      const existing = await this.#cards(ops, { transaction: true }).findOne(where);
      if (!existing) return null;
      const deleted = await this.#cards(ops, { transaction: true }).deleteMany(where);
      if (deleted === 0) return null;
      unfollowed =
        (await ops.deleteMany(FACTORY_WORK_ITEM_SUBSCRIPTIONS_SCHEMA.name, { org_id: orgId, work_item_id: id })) > 0;
      if (purgeRuleState && existing.external_source?.externalId) {
        await this.#purgeRuleState(ops, {
          orgId,
          factoryProjectId: existing.factory_project_id,
          sourceKeys: [existing.external_source.externalId],
        });
      }
      await this.#cards(ops, { transaction: true }).updateMany(
        { org_id: orgId, parent_work_item_id: id },
        { parent_work_item_id: null, updated_at: new Date() },
      );
      return toWorkItem(existing);
    });
    if (card && unfollowed) this.projectSubscriptions.announce({ orgId, factoryProjectId: card.factoryProjectId });
    return card;
  }
}
