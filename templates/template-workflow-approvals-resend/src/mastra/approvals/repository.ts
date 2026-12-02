import { setTimeout as delay } from 'node:timers/promises';
import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { recoveryIO } from '../recovery-io.ts';
import type { ApprovalCorrelation, ApprovalProposal } from './policy.ts';

/** Template-owned immutable proposals and approval lifecycle rows. */
export const REQUESTS = 'approval_requests';
/** Template-owned notification eligibility rows. Delivery is handled separately. */
export const NOTIFICATIONS = 'approval_notifications';
export const PROVIDER_PAUSES = 'approval_provider_pauses';
/** Template-owned durable native dispatch queue. Recording a decision does not execute work. */
export const DISPATCHES = 'approval_dispatches';
/** One logical simulated result per immutable approval. */
export const OUTCOMES = 'approval_outcomes';
const RECONCILIATION_PAGE_SIZE = 32;
const SCHEMA_TIMEOUT_MS = 30_000;
const UNRESOLVED_REQUEST_PREDICATE = `"state" IN ('awaiting_suspension', 'pending')`;
const ACTIONABLE_NOTIFICATION_PREDICATE = `"state" IN ('blocked', 'queued', 'retry_due', 'sending')`;
const NOTIFICATION_DUE_AT = `CASE notification."state"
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
  /** Conservative start of the provider replay window. A quota or rate-limit rejection restores the previous value. */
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
export interface ProviderPause extends Record<string, unknown> {
  providerIdentity: string;
  rateLimitRetryAt: number;
  dailyQuotaRetryAt: number;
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
    indexes: [{ name: 'approval_notification_state_first_attempt', columns: ['state', 'firstAttemptAt'] }],
  },
  {
    name: PROVIDER_PAUSES,
    columns: {
      providerIdentity: { type: 'text', primaryKey: true },
      rateLimitRetryAt: { type: 'bigint', default: 0 },
      dailyQuotaRetryAt: { type: 'bigint', default: 0 },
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

// A timed-out callback can resume after the pool has returned its connection. Fence every subsequent SQL call.
function abortableTransaction<T>(
  ops: FactoryStorageOps,
  work: (ops: FactoryStorageOps) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  const guarded = new Proxy(ops, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== 'function') return method;
      return (...args: unknown[]) => {
        signal.throwIfAborted();
        return Reflect.apply(method, target, args);
      };
    },
  });
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(() => work(guarded))
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Owns only template tables. Transaction callbacks must use the supplied operations. */
export class ApprovalRepository {
  private readonly storage: FactoryStorage;
  private readonly schemaTimeoutMs: number;
  private ready?: Promise<void>;

  /** @param storage Shared factory storage backing both template tables and native Mastra storage. */
  constructor(storage: FactoryStorage, schemaTimeoutMs = SCHEMA_TIMEOUT_MS) {
    this.storage = storage;
    this.schemaTimeoutMs = schemaTimeoutMs;
  }

  /** Creates or updates the approval collections on the selected database. */
  initialize(): Promise<void> {
    return recoveryIO(
      'write',
      () =>
        (this.ready ??= this.initializeSchema().catch(error => {
          this.ready = undefined;
          throw error;
        })),
    );
  }

  private async initializeSchema(): Promise<void> {
    const deadline = new AbortController();
    const timeout = delay(this.schemaTimeoutMs, undefined, { signal: deadline.signal }).then(() => {
      const error = new Error('Approval schema initialization timed out');
      deadline.abort(error);
      throw error;
    });
    try {
      await Promise.race([this.ensureSchema(deadline.signal), timeout]);
    } finally {
      deadline.abort();
    }
  }

  private async ensureSchema(signal: AbortSignal): Promise<void> {
    await this.storage.ensureCollections(schemas);
    // Drivers may finish DDL after the deadline. An expired attempt must not start the next statement.
    signal.throwIfAborted();
    // FactoryStorage's declarative indexes lack predicates. A new name also upgrades existing databases.
    const { query } = this.reconciliationDatabase();
    await query(`CREATE INDEX IF NOT EXISTS "approval_unresolved_deadline"
      ON "${REQUESTS}" ("expiresAt", "createdAt", "id", "state") WHERE ${UNRESOLVED_REQUEST_PREDICATE}`);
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
    return recoveryIO('write', signal =>
      this.storage.withTransaction(ops => (signal ? abortableTransaction(ops, work, signal) : work(ops)), {
        isolationLevel: 'serializable',
      }),
    );
  }

  /**
   * Reads an approval without changing lifecycle state.
   * @param id Approval request ID.
   */
  async get(id: string): Promise<ApprovalRequest | null> {
    await this.initialize();
    return recoveryIO('read', () => this.storage.ops.findOne<ApprovalRequest>(REQUESTS, { id }));
  }

  /**
   * Reads queued native work without executing it.
   * @param id Approval request ID used as the unique dispatch key.
   */
  async dispatch(id: string): Promise<ResumeDispatch | null> {
    await this.initialize();
    return recoveryIO('read', () => this.storage.ops.findOne<ResumeDispatch>(DISPATCHES, { approvalId: id }));
  }

  /**
   * Reads notification eligibility without sending email.
   * @param id Approval request ID used as the notification key.
   */
  async notification(id: string): Promise<ApprovalNotification | null> {
    await this.initialize();
    return recoveryIO('read', () => this.storage.ops.findOne<ApprovalNotification>(NOTIFICATIONS, { approvalId: id }));
  }

  /** Reads the latest shared pause for this provider without claiming an approval. */
  async providerPause(providerIdentity: string): Promise<ProviderPause | null> {
    await this.initialize();
    return recoveryIO('read', () => this.storage.ops.findOne<ProviderPause>(PROVIDER_PAUSES, { providerIdentity }));
  }

  /** Reads a durable logical result without performing work. */
  async outcome(id: string): Promise<ApprovalOutcome | null> {
    await this.initialize();
    return recoveryIO('read', () => this.storage.ops.findOne(OUTCOMES, { approvalId: id }));
  }

  /** Lists dispatches requiring recovery, including expired leases. */
  async dispatches(): Promise<ResumeDispatch[]> {
    await this.initialize();
    return recoveryIO('read', () =>
      this.storage.ops.findMany<ResumeDispatch>(DISPATCHES, { state: { in: ['queued', 'retry_due', 'dispatching'] } }),
    );
  }

  /** Finds exhausted resume attempts whose native call may still have completed. */
  async exhaustedResumes(): Promise<ResumeDispatch[]> {
    await this.initialize();
    return recoveryIO('read', () =>
      this.storage.ops.findMany<ResumeDispatch>(DISPATCHES, {
        action: 'resume',
        state: 'attention_required',
        errorCategory: { in: ['attempt-limit-reached', 'native-resume-failed'] },
      }),
    );
  }

  /** Pages overdue requests and eligible notification work as of the start of the pass, in deadline order. */
  async *unresolved(
    now: number,
    pause?: { expiresBy: number; firstAttemptBy: number },
  ): AsyncGenerator<ApprovalRequestMetadata> {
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
      // Overdue requests expire independently of notification state or existence.
      // Once the cursor is in the future, it alone supplies the lower deadline bound for that branch.
      const futureDeadline = after && after.expiresAt > now ? '' : `AND request."expiresAt" > ${parameter}1`;
      let eligible: string;
      if (pause) {
        const expiresBy = parameter + args.push(pause.expiresBy);
        const firstAttemptBy = parameter + args.push(pause.firstAttemptBy);
        // Start with blocked suspensions and previous attempts. Fresh queued deliveries can wait for quota.
        eligible = `request."id" IN (
          SELECT "approvalId" FROM "${NOTIFICATIONS}" WHERE "state" = 'blocked'
        ) AND request."state" = 'awaiting_suspension'
        OR request."id" IN (
          SELECT notification."approvalId" FROM "${NOTIFICATIONS}" AS notification
          JOIN "${REQUESTS}" AS attempted ON attempted."id" = notification."approvalId"
          WHERE ((notification."state" IN ('queued', 'retry_due', 'sending') AND notification."firstAttemptAt" IS NOT NULL)
              OR (notification."state" = 'retry_due' AND notification."attempts" > 0))
            AND (${NOTIFICATION_DUE_AT}) <= ${parameter}1
            AND (attempted."expiresAt" <= ${expiresBy} OR notification."firstAttemptAt" <= ${firstAttemptBy})
        )`;
      } else {
        eligible = `EXISTS (
            SELECT 1 FROM "${NOTIFICATIONS}" AS notification
            WHERE notification."approvalId" = request."id"
              AND ${ACTIONABLE_NOTIFICATION_PREDICATE} AND (${NOTIFICATION_DUE_AT}) <= ${parameter}1
              AND (notification."state" <> 'blocked' OR request."state" = 'awaiting_suspension')
          )`;
      }
      const sql = `WITH overdue AS (
        SELECT ${columns} FROM "${REQUESTS}" AS request
        WHERE ${UNRESOLVED_REQUEST_PREDICATE} AND request."expiresAt" <= ${parameter}1 ${cursor}
        ORDER BY ${order} LIMIT ${RECONCILIATION_PAGE_SIZE}
      )
        SELECT * FROM overdue
        UNION ALL
        SELECT ${columns} FROM "${REQUESTS}" AS request
        WHERE ${UNRESOLVED_REQUEST_PREDICATE} ${futureDeadline} ${cursor} AND (${eligible})
        ORDER BY ${order} LIMIT ${RECONCILIATION_PAGE_SIZE}`;
      const { rows } = await recoveryIO('read', () => query(sql, args));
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
