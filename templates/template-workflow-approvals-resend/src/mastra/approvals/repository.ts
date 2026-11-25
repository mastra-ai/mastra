import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import type { ApprovalCorrelation, ApprovalProposal } from './policy.ts';

/** Template-owned immutable proposals and approval lifecycle rows. */
export const REQUESTS = 'approval_requests';
/** Template-owned notification eligibility rows. Delivery is handled separately. */
export const NOTIFICATIONS = 'approval_notifications';
/** Template-owned durable native dispatch queue. Recording a decision does not execute work. */
export const DISPATCHES = 'approval_dispatches';
/** One logical simulated result per immutable approval. */
export const OUTCOMES = 'approval_outcomes';
const RECONCILIATION_PAGE_SIZE = 32;
const UNRESOLVED_REQUEST_PREDICATE = `"state" IN ('awaiting_suspension', 'pending')`;
const ACTIONABLE_NOTIFICATION_PREDICATE = `"state" IN ('blocked', 'queued', 'retry_due', 'sending')`;
const NOTIFICATION_DUE_AT = `CASE "state"
  WHEN 'retry_due' THEN COALESCE("nextAttemptAt", 0)
  WHEN 'sending' THEN COALESCE("claimExpiresAt", 0)
  ELSE 0 END`;
/** Terminal reviewer decision. Distinct from native workflow completion. */
export type Resolution = 'approved' | 'declined';
/** Approval lifecycle. Expiry and revocation cannot authorize public decisions. */
export type ApprovalState = 'awaiting_suspension' | 'pending' | Resolution | 'expired' | 'revoked' | 'cancel_requested';
/** Durable notification delivery state, independent of the approval decision. */
export interface ApprovalNotification extends Record<string, unknown> {
  approvalId: string;
  state: 'blocked' | 'queued' | 'sending' | 'accepted' | 'retry_due' | 'attention_required' | 'closed';
  firstAttemptAt: number | null;
  nextAttemptAt: number | null;
  claimExpiresAt: number | null;
  claimVersion: number;
  attempts: number;
  providerKey: string | null;
  providerIdentity: string | null;
  payloadFingerprint: string | null;
  frozenInputs: { version: 1; sender: string } | null;
  acceptedId: string | null;
  errorCategory: string | null;
}
/** Persisted immutable proposal, token bindings and mutable approval lifecycle. */
export interface ApprovalRequest extends ApprovalCorrelation, Record<string, unknown> {
  /** Stable approval UUID, unique across workflow checkpoints. */
  id: string;
  /** Validated frozen reviewer, content, operation and policy. */
  proposal: ApprovalProposal;
  /** Versioned canonical digest of the complete validated proposal. */
  proposalDigest: string;
  /** Versioned canonical digest of proposal.operation, also stored by the workflow step. */
  operationDigest: string;
  /** Original staging time in epoch milliseconds. */
  createdAt: number;
  /** Fixed exclusive deadline in epoch milliseconds. Equality is expired. */
  expiresAt: number;
  /** Current approval lifecycle, independent of workflow and dispatch state. */
  state: ApprovalState;
  /** Eligibility time recorded at the decision's write boundary, in epoch milliseconds. Null until recorded. */
  decidedAt: number | null;
  /** Winning email or trusted local operator source, or null while unresolved. */
  decisionSource: 'email' | 'operator' | null;
  /** Verified host reviewer ID for an identity-required email decision, or null for other decisions. */
  verifiedReviewerId: string | null;
  /** Signed claim format version. Currently 1. */
  tokenVersion: number;
  /** Secret random seed used to reproduce both action-specific identifiers. */
  nonce: string;
  /** SHA-256 hash of the deterministic approve token identifier. */
  approveIdHash: string;
  /** SHA-256 hash of the deterministic decline token identifier. */
  declineIdHash: string;
  /** HTTPS public origin frozen for reproducible action links. */
  origin: string;
}
export type ApprovalRequestMetadata = Pick<ApprovalRequest, 'id' | 'state' | 'expiresAt' | 'createdAt'>;

// PostgreSQL and LibSQL can return BIGINT columns as strings or bigints depending on driver settings.
type MetadataRow = Pick<ApprovalRequestMetadata, 'id' | 'state'> & {
  expiresAt: number | string | bigint;
  createdAt: number | string | bigint;
};
/** Native dispatch persisted in the same transaction as its winning decision or intervention. */
export interface ResumeDispatch extends Record<string, unknown> {
  /** Approval request ID and unique dispatch key. */
  approvalId: string;
  /** Original registered workflow ID. */
  workflowId: string;
  /** Original persisted run ID. */
  runId: string;
  /** Original top-level approval step ID. */
  stepId: string;
  /** Native operation to dispatch against the original run. */
  action: 'resume' | 'cancel';
  /** Queued work awaiting the workflow coordinator. */
  state: 'queued' | 'dispatching' | 'resumed' | 'canceled' | 'retry_due' | 'attention_required';
  attempts: number;
  claimVersion: number;
  claimExpiresAt: number | null;
  nextAttemptAt: number | null;
  errorCategory: string | null;
  /** Eligibility time of the associated decision, in epoch milliseconds. */
  createdAt: number;
}
export interface ApprovalOutcome extends Record<string, unknown> {
  approvalId: string;
  operationDigest: string;
  decision: Resolution;
  protectedEffect: boolean;
}
const schemas: CollectionSchema[] = [
  {
    name: OUTCOMES,
    columns: {
      approvalId: { type: 'text', primaryKey: true },
      operationDigest: { type: 'text' },
      decision: { type: 'text' },
      protectedEffect: { type: 'boolean' },
    },
  },
  {
    name: REQUESTS,
    columns: {
      id: { type: 'text', primaryKey: true },
      workflowId: { type: 'text' },
      runId: { type: 'text' },
      stepId: { type: 'text' },
      proposal: { type: 'json' },
      proposalDigest: { type: 'text' },
      operationDigest: { type: 'text' },
      createdAt: { type: 'bigint' },
      expiresAt: { type: 'bigint' },
      state: { type: 'text' },
      decidedAt: { type: 'bigint', nullable: true },
      decisionSource: { type: 'text', nullable: true },
      verifiedReviewerId: { type: 'text', nullable: true },
      tokenVersion: { type: 'integer' },
      nonce: { type: 'text' },
      approveIdHash: { type: 'text' },
      declineIdHash: { type: 'text' },
      origin: { type: 'text' },
    },
    uniqueIndexes: [{ name: 'approval_correlation', columns: ['workflowId', 'runId', 'stepId'] }],
  },
  {
    name: NOTIFICATIONS,
    columns: {
      approvalId: { type: 'text', primaryKey: true },
      state: { type: 'text' },
      firstAttemptAt: { type: 'bigint', nullable: true },
      nextAttemptAt: { type: 'bigint', nullable: true },
      claimExpiresAt: { type: 'bigint', nullable: true },
      claimVersion: { type: 'integer', default: 0 },
      attempts: { type: 'integer', default: 0 },
      providerKey: { type: 'text', nullable: true },
      providerIdentity: { type: 'text', nullable: true },
      payloadFingerprint: { type: 'text', nullable: true },
      frozenInputs: { type: 'json', nullable: true },
      acceptedId: { type: 'text', nullable: true },
      errorCategory: { type: 'text', nullable: true },
    },
  },
  {
    name: DISPATCHES,
    columns: {
      approvalId: { type: 'text', primaryKey: true },
      workflowId: { type: 'text' },
      runId: { type: 'text' },
      stepId: { type: 'text' },
      action: { type: 'text' },
      state: { type: 'text' },
      createdAt: { type: 'bigint' },
      attempts: { type: 'integer', default: 0 },
      claimVersion: { type: 'integer', default: 0 },
      claimExpiresAt: { type: 'bigint', nullable: true },
      nextAttemptAt: { type: 'bigint', nullable: true },
      errorCategory: { type: 'text', nullable: true },
    },
  },
];

/** Owns only template tables. Transaction callbacks must use the supplied operations. */
export class ApprovalRepository {
  private readonly storage: FactoryStorage;
  private ready?: Promise<void>;

  /** @param storage Shared factory storage backing both template tables and native Mastra storage. */
  constructor(storage: FactoryStorage) {
    this.storage = storage;
  }

  /** Creates or updates the approval collections on the selected database. */
  initialize(): Promise<void> {
    return (this.ready ??= this.ensureSchema().catch(error => {
      this.ready = undefined;
      throw error;
    }));
  }

  private async ensureSchema(): Promise<void> {
    await this.storage.ensureCollections(schemas);
    // FactoryStorage's declarative indexes lack predicates. A new name also upgrades existing databases.
    const { query } = this.reconciliationDatabase();
    await query(`CREATE INDEX IF NOT EXISTS "approval_unresolved_deadline"
      ON "${REQUESTS}" ("expiresAt", "createdAt", "id", "state") WHERE ${UNRESOLVED_REQUEST_PREDICATE}`);
    await query(`CREATE INDEX IF NOT EXISTS "approval_notification_due"
      ON "${NOTIFICATIONS}" ((${NOTIFICATION_DUE_AT})) WHERE ${ACTIONABLE_NOTIFICATION_PREDICATE}`);
  }

  private reconciliationDatabase() {
    const database = this.storage.authDatabase?.();
    if (database?.dialect === 'postgres') {
      const pool = database.pool as {
        query(sql: string, args: (number | string)[]): Promise<{ rows: MetadataRow[] }>;
      };
      return { parameter: '$', query: (sql: string, args: (number | string)[] = []) => pool.query(sql, args) };
    }
    if (database?.dialect === 'libsql') {
      const client = database.client as {
        execute(input: { sql: string; args: (number | string)[] }): Promise<{ rows: MetadataRow[] }>;
      };
      return { parameter: '?', query: (sql: string, args: (number | string)[] = []) => client.execute({ sql, args }) };
    }
    throw new Error('Approval reconciliation requires LibSQL or PostgreSQL storage');
  }

  /**
   * Runs work atomically after initializing template tables.
   * @param work Callback using only the supplied transaction-bound operations. Failures roll back all writes.
   */
  async transaction<T>(work: (ops: FactoryStorageOps) => Promise<T>): Promise<T> {
    await this.initialize();
    // Preserve read/write isolation across concurrent decisions, claims, and staging attempts.
    return this.storage.withTransaction(work, { isolationLevel: 'serializable' });
  }

  /**
   * Reads an approval without changing lifecycle state.
   * @param id Approval request ID.
   */
  async get(id: string): Promise<ApprovalRequest | null> {
    await this.initialize();
    return this.storage.ops.findOne<ApprovalRequest>(REQUESTS, { id });
  }

  /**
   * Reads queued native work without executing it.
   * @param id Approval request ID used as the unique dispatch key.
   */
  async dispatch(id: string): Promise<ResumeDispatch | null> {
    await this.initialize();
    return this.storage.ops.findOne<ResumeDispatch>(DISPATCHES, { approvalId: id });
  }

  /**
   * Reads notification eligibility without sending email.
   * @param id Approval request ID used as the notification key.
   */
  async notification(id: string): Promise<ApprovalNotification | null> {
    await this.initialize();
    return this.storage.ops.findOne(NOTIFICATIONS, { approvalId: id });
  }

  /** Reads a durable logical result without performing work. */
  async outcome(id: string): Promise<ApprovalOutcome | null> {
    await this.initialize();
    return this.storage.ops.findOne(OUTCOMES, { approvalId: id });
  }

  /** Lists dispatches requiring recovery, including expired leases. */
  async dispatches(): Promise<ResumeDispatch[]> {
    await this.initialize();
    return this.storage.ops.findMany(DISPATCHES, { state: { in: ['queued', 'retry_due', 'dispatching'] } });
  }

  /** Pages overdue requests and eligible notification work as of the start of the pass, in deadline order. */
  async *unresolved(now: number): AsyncGenerator<ApprovalRequestMetadata> {
    await this.initialize();
    // FactoryStorage list operations read every column. Use the shared database connection for this projection.
    const { parameter, query } = this.reconciliationDatabase();
    const columns = `request."id", request."state", request."expiresAt", request."createdAt"`;
    const order = `"expiresAt", "createdAt", "id"`;
    let after: ApprovalRequestMetadata | undefined;
    while (true) {
      const args = after ? [now, after.expiresAt, after.createdAt, after.id] : [now];
      const cursor = after
        ? `AND (request."expiresAt", request."createdAt", request."id") > (${parameter}2, ${parameter}3, ${parameter}4)`
        : '';
      // Split overdue approvals from future approvals so each group can use its own index.
      // Overdue approvals sort first, so the range scan only needs one page.
      const sql = `WITH overdue AS (
        SELECT ${columns} FROM "${REQUESTS}" AS request
        WHERE ${UNRESOLVED_REQUEST_PREDICATE} AND request."expiresAt" <= ${parameter}1 ${cursor}
        ORDER BY ${order} LIMIT ${RECONCILIATION_PAGE_SIZE}
      )
        SELECT * FROM overdue
        UNION ALL
        SELECT ${columns} FROM (
          SELECT "approvalId", "state" FROM "${NOTIFICATIONS}"
          WHERE ${ACTIONABLE_NOTIFICATION_PREDICATE} AND (${NOTIFICATION_DUE_AT}) <= ${parameter}1
        ) AS notification
        CROSS JOIN "${REQUESTS}" AS request
        WHERE request."id" = notification."approvalId"
          AND request.${UNRESOLVED_REQUEST_PREDICATE} AND request."expiresAt" > ${parameter}1
          AND (notification."state" <> 'blocked' OR request."state" = 'awaiting_suspension') ${cursor}
        ORDER BY ${order} LIMIT ${RECONCILIATION_PAGE_SIZE}`;
      const { rows } = await query(sql, args);
      const page = rows.map(({ id, state, expiresAt, createdAt }) => ({
        id,
        state,
        expiresAt: Number(expiresAt),
        createdAt: Number(createdAt),
      }));
      if (!page.length) return;
      after = page.at(-1);
      yield* page;
      if (page.length < RECONCILIATION_PAGE_SIZE) return;
    }
  }
}
