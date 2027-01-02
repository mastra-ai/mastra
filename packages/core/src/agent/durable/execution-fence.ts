/**
 * Execution fence for DurableAgent runs (#23734).
 *
 * Every execution that drives a durable run (`stream()`, `generate()`,
 * `resume()`, `recover()`) claims the run under a fresh execution id.
 * `recover()` claims only a run nobody holds; `recover({ force: true })` takes
 * the claim over immediately, so a still-running original execution is
 * superseded without waiting for a TTL. The original checks its claim at
 * every step boundary and before its terminal writes, and stops instead of
 * overwriting the recovered answer.
 *
 * Ownership lives in one of two places:
 *
 * - Storage, when the workflows store supports run fencing. The store keeps a
 *   per-run owner record whose generation goes up on every claim. The memory
 *   store is raised to the same generation. Writes that carry the claim's
 *   fence are rejected by storage once a newer claim exists, which closes the
 *   gap between a check and the write it guards.
 * - A pubsub lease otherwise. This gives liveness only: a window of
 *   milliseconds remains between a successful check and the write it guards.
 *   With `NoopLeaseProvider` every check passes, which preserves the previous
 *   single-process behavior.
 */
import { ErrorCategory, ErrorDomain, MastraError, MastraNonRetryableError } from '../../error';
import { NoopLeaseProvider, resolveLeaseProvider } from '../../events/pubsub';
import type { LeaseProvider, PubSub } from '../../events/pubsub';
import type { IMastraLogger } from '../../logger';
import type { Mastra } from '../../mastra';
import { createRunScope, createRunScopeKey } from '../../mastra/run-scope';
import type { RunScope, RunScopeKey } from '../../mastra/run-scope';
import type { RequestContext } from '../../request-context';
import type { MemoryStorage } from '../../storage/domains/memory/base';
import type { WorkflowsStorage } from '../../storage/domains/workflows/base';
import { isRunFenceConflictError, matchesRunFence, runOutsideRunFenceScope } from '../../storage/run-fencing';
import type { RunFence, RunFenceScope } from '../../storage/run-fencing';
import { PUBSUB_SYMBOL } from '../../workflows/constants';
import { MASTRA_DURABLE_EXECUTIONS_KEY } from '../request-context-snapshot';
import { AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from '../run-ownership';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { DurableStepIds } from './constants';
import { ExecutionOwnershipGuard } from './execution-ownership-guard';
import {
  executionLost,
  executionTransport,
  lostCheckOf,
  withExecutionStreamProducer,
} from './execution-stream-publisher';
import { currentRunFenceScope, runInRunFenceScope } from './run-fence-scope';
import { getRunRegistryEntry } from './run-registry';

/** Execution lease timing follows the agent thread lease (`MASTRA_AGENT_THREAD_LEASE_TTL_MS`). */
export const EXECUTION_LEASE_TTL_MS = AGENT_LEASE_TTL_MS;
export const EXECUTION_LEASE_RENEW_INTERVAL_MS = AGENT_LEASE_RENEW_INTERVAL_MS;
/**
 * Heartbeat ticks a storage-backed execution goes without a confirmed renewal before it gives up the run: a TTL's
 * worth while renewals fail, and one more TTL while a renewal is still in flight, since one queued behind other writes
 * can still extend the lease. Ticks, not elapsed time, because a stalled process misses ticks without failing any.
 */
const STORAGE_FAILED_RENEWAL_TICKS = Math.ceil(EXECUTION_LEASE_TTL_MS / EXECUTION_LEASE_RENEW_INTERVAL_MS);
const STORAGE_PENDING_RENEWAL_TICKS = 2 * STORAGE_FAILED_RENEWAL_TICKS;
/** Allowance for the store's clock running ahead of this process when reading a renewed lease's expiry. */
const STORE_CLOCK_SKEW_MS = EXECUTION_LEASE_RENEW_INTERVAL_MS;
const VERIFY_RETRY_DELAY_MS = 250;
const TAKEOVER_ATTEMPTS = 3;
const EXECUTION_CLAIM_WAIT_MS = 5_000;
const CLAIM_POLL_INTERVAL_MS = 100;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms)));

/**
 * What a release of a claim answered, or false when it has not answered within one renewal interval. A release can
 * hang; a renewal result must never wait on one longer than that.
 */
async function releaseAnswer(
  release: Promise<boolean> | undefined,
  deadline = Date.now() + EXECUTION_LEASE_RENEW_INTERVAL_MS,
): Promise<boolean> {
  if (!release) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unanswered = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
    timer.unref?.();
  });
  try {
    return await Promise.race([release, unanswered]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The releases of one claim this fence knows about, as one answer: true as soon as any of them confirmed the claim,
 * false once every one answered without confirming it. A failed release left the claim held, so a later one can
 * confirm it, and an earlier release that hangs must not hide that. A release added while the answer is still open
 * joins that same answer, so a renewal already waiting on it sees the later confirmation.
 */
class ReleaseAnswers {
  #answer?: Promise<boolean>;
  #resolve?: (confirmed: boolean) => void;
  #unanswered = 0;
  #confirmed = false;

  /** The current answer, or undefined while no release was added. */
  get answer(): Promise<boolean> | undefined {
    return this.#answer;
  }

  /**
   * The current answer, opened now when no release was added yet, so a waiter also sees a release that starts
   * later. It stays unanswered until a release answers; callers bound the wait.
   */
  awaitAnswer(): Promise<boolean> {
    if (this.#confirmed) return Promise.resolve(true);
    if (!this.#resolve) this.#answer = new Promise<boolean>(resolve => (this.#resolve = resolve));
    return this.#answer!;
  }

  add(release: Promise<boolean>): void {
    if (this.#confirmed) return;
    if (!this.#resolve) this.#answer = new Promise<boolean>(resolve => (this.#resolve = resolve));
    const resolve = this.#resolve!;
    this.#unanswered += 1;
    void release.then(confirmed => {
      if (this.#resolve !== resolve) return;
      if (confirmed) {
        this.#confirmed = true;
        this.#resolve = undefined;
        resolve(true);
      } else if (--this.#unanswered === 0) {
        // Every release so far answered without confirming. A later release starts a new answer.
        this.#resolve = undefined;
        resolve(false);
      }
    });
  }
}

export { MASTRA_DURABLE_EXECUTIONS_KEY };

export const EXECUTION_SUPERSEDED_ERROR_ID = 'DURABLE_AGENT_EXECUTION_SUPERSEDED';
export const EXECUTION_UNVERIFIED_ERROR_ID = 'DURABLE_AGENT_EXECUTION_UNVERIFIED';
export const EXECUTION_ABANDONED_ERROR_ID = 'DURABLE_AGENT_EXECUTION_ABANDONED';
export const EXECUTION_CONFLICT_ERROR_ID = 'DURABLE_AGENT_EXECUTION_CONFLICT';
export const RECOVER_RUN_ACTIVE_LOCALLY_ERROR_ID = 'DURABLE_AGENT_RECOVER_RUN_ACTIVE_LOCALLY';
export const RUN_ACTIVE_ERROR_ID = 'DURABLE_AGENT_RUN_ACTIVE';
/** Shortest delay {@link RUN_ACTIVE_ERROR_ID} suggests before retrying, so a skewed clock can't cause a tight loop. */
const MIN_RETRY_DELAY_MS = 1_000;

type ExecutionLossErrorId =
  | typeof EXECUTION_SUPERSEDED_ERROR_ID
  | typeof EXECUTION_UNVERIFIED_ERROR_ID
  | typeof EXECUTION_ABANDONED_ERROR_ID;

const EXECUTION_LOSS_MESSAGES: Record<ExecutionLossErrorId, (runId: string) => string> = {
  [EXECUTION_SUPERSEDED_ERROR_ID]: runId =>
    `Run ${runId} lost its execution lease (taken over by another execution, or expired); this execution stopped without writing.`,
  [EXECUTION_UNVERIFIED_ERROR_ID]: runId =>
    `Run ${runId}: could not verify that this execution still owns the run; stopping without writing.`,
  [EXECUTION_ABANDONED_ERROR_ID]: runId =>
    `Run ${runId}: the process shut down before this execution finished; it stopped without writing and released the run.`,
};
type ExecutionDetails = { agentId: string; runId: string; executionId: string };

/**
 * Thrown when an execution can no longer prove it owns its run. Extends
 * `MastraNonRetryableError` so the workflow engine fails the step instead of
 * retrying it.
 */
export class DurableExecutionFenceError extends MastraNonRetryableError {
  readonly id: ExecutionLossErrorId;
  readonly domain = ErrorDomain.AGENT;
  readonly category = ErrorCategory.SYSTEM;
  readonly details: ExecutionDetails;

  constructor(id: ExecutionLossErrorId, details: ExecutionDetails, cause?: unknown) {
    super(EXECUTION_LOSS_MESSAGES[id](details.runId), cause === undefined ? undefined : { cause });
    this.name = 'DurableExecutionFenceError';
    this.id = id;
    this.details = details;
  }
}

/**
 * `recover()` refused a run that is still live. `details.retryAt` (epoch ms,
 * local clock) is when the evidence it is live lapses unless renewed, clamped
 * to at least a second from now and at most one TTL.
 */
function runActiveError(args: {
  agentId: string;
  runId: string;
  attempt: ClaimAttempt;
  untrackedRun?: UntrackedRunLiveness;
}): MastraError {
  const { agentId, runId, attempt } = args;
  const liveBy = attempt.liveBy ?? 'claim';
  const ttlMs = liveBy === 'thread-lease' && args.untrackedRun ? args.untrackedRun.ttlMs : EXECUTION_LEASE_TTL_MS;
  const now = Date.now();
  const remainingMs = attempt.leaseExpiresAt ? attempt.leaseExpiresAt.getTime() - now : ttlMs;
  return new MastraError({
    id: RUN_ACTIVE_ERROR_ID,
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    text: `Durable run ${runId} is still being executed. Retry once it stops, or call recover(runId, { force: true }) to take it over.`,
    details: {
      agentId,
      runId,
      liveBy,
      ...(attempt.holder ? { holder: attempt.holder } : {}),
      leaseExpiresAt: attempt.leaseExpiresAt?.toISOString() ?? null,
      retryAt: now + Math.min(Math.max(remainingMs, MIN_RETRY_DELAY_MS), ttlMs),
    },
  });
}

/**
 * Whether `error` (or anything in its cause chain) reports that an execution
 * lost ownership, including storage rejecting one of its writes. Matches on
 * `id` so serialized errors from the evented engine and wrappers such as the
 * nested-workflow `MastraNonRetryableError` match too.
 */
export function isExecutionFenceError(error: unknown): boolean {
  if (isRunFenceConflictError(error)) return true;
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const id = (current as { id?: unknown }).id;
    if (typeof id === 'string' && Object.hasOwn(EXECUTION_LOSS_MESSAGES, id)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function executionLeaseKey(agentId: string, runId: string): string {
  return `mastra:durable-agent-execution:v1:${JSON.stringify([agentId, runId])}`;
}

export { resolveLeaseProvider };

/**
 * Whether a store implements run fencing. Tolerates stores built against an
 * older contract. Rejects when the store can't tell yet.
 */
export async function supportsRunFencing(store: WorkflowsStorage | MemoryStorage | undefined): Promise<boolean> {
  return typeof store?.supportsRunFencing === 'function' && (await store.supportsRunFencing());
}

/**
 * Generation of the latest storage claim on a run, which is what the claiming
 * execution tags its stream events with. Undefined when storage holds no claim
 * for the run, including runs fenced by a pubsub lease, whose events carry no
 * generation.
 */
export async function readRunGeneration(mastra: Mastra | undefined, runId: string): Promise<number | undefined> {
  const store = await mastra?.getStorage()?.getStore('workflows');
  if (!(await supportsRunFencing(store))) return undefined;
  return (await store!.getRunOwnership({ runId }))?.generation;
}

/** The claim an execution holds on a run, as carried on its RequestContext. */
export interface DurableExecutionClaim {
  executionId: string;
  /** Resolves the same lease backend on an evented worker. */
  agentId?: string;
  /** Storage claim generation. Absent when ownership is a pubsub lease. */
  generation?: number;
  /** Whether the memory store was raised to this claim's generation. */
  memoryFenced?: boolean;
  /** The existing thread lease to renew with this run's claim. */
  threadId?: string;
  resourceId?: string;
  /**
   * The thread stream the process that took this claim registered for its output. It travels with the claim for
   * processes that handle the run's deliveries but hold no record of the stream, which only the registering process
   * has.
   */
  threadStream?: ClaimThreadStream;
}

/**
 * The thread stream a claim's execution writes to. `mode: 'produced'` means every process that publishes the run's
 * output also writes it to the thread stream, and the registering process relays nothing; a stream without a mode
 * is relayed by the process that registered it. A produced stream also names its thread, because processes that
 * execute the run may hold no record of it, and the claim's own `threadId` is set only where workers renew the lease.
 */
export interface ClaimThreadStream {
  streamId: string;
  mode?: 'produced';
  threadId?: string;
  resourceId?: string;
}

/** The thread a produced stream writes to, or `undefined` for a relayed stream or one that names no thread. */
export function producedThreadStream(
  claim: Pick<DurableExecutionClaim, 'threadStream'> | undefined,
): (ClaimThreadStream & { mode: 'produced'; threadId: string }) | undefined {
  const stream = claim?.threadStream;
  if (stream?.mode !== 'produced' || stream.threadId === undefined) return undefined;
  return stream as ClaimThreadStream & { mode: 'produced'; threadId: string };
}

/** Keep only the well-formed fields of a thread stream read from a claim that may have crossed a process as JSON. */
function readClaimThreadStream(value: unknown): ClaimThreadStream | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { streamId, mode, threadId, resourceId } = value as Partial<ClaimThreadStream>;
  if (typeof streamId !== 'string') return undefined;
  return {
    streamId,
    ...(mode === 'produced' ? { mode } : {}),
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(typeof resourceId === 'string' ? { resourceId } : {}),
  };
}

/**
 * The claim `requestContext` carries for `runId`, keeping only well-formed fields: the context may have crossed a
 * process boundary as JSON, so a field of the wrong shape is dropped rather than trusted.
 */
export function getExecutionClaim(
  requestContext: RequestContext | undefined,
  runId: string,
): DurableExecutionClaim | undefined {
  const executions = requestContext?.getRaw?.(MASTRA_DURABLE_EXECUTIONS_KEY);
  if (!executions || typeof executions !== 'object') return undefined;
  const claim = (executions as Record<string, unknown>)[runId];
  if (!claim || typeof claim !== 'object') return undefined;
  const { executionId, generation, memoryFenced, agentId, threadId, resourceId, threadStream } =
    claim as Partial<DurableExecutionClaim>;
  if (typeof executionId !== 'string') return undefined;
  const stream = readClaimThreadStream(threadStream);
  return {
    executionId,
    ...(typeof agentId === 'string' ? { agentId } : {}),
    ...(typeof threadId === 'string' ? { threadId } : {}),
    ...(typeof resourceId === 'string' ? { resourceId } : {}),
    ...(stream ? { threadStream: stream } : {}),
    ...(typeof generation === 'number' ? { generation } : {}),
    ...(memoryFenced === true ? { memoryFenced } : {}),
  };
}

type ExecutionParentWorkflow = { runId: string; parentWorkflow?: ExecutionParentWorkflow };

/** Select only the delivering run or its nearest explicitly declared workflow ancestor. */
export function getExecutionClaimScope(
  requestContext: RequestContext,
  runId: string,
  parentWorkflow?: ExecutionParentWorkflow,
): { runId: string; claim: DurableExecutionClaim; nestedRunIds: string[] } | undefined {
  const nestedRunIds: string[] = [];
  let currentRunId = runId;
  let parent = parentWorkflow;
  while (true) {
    const claim = getExecutionClaim(requestContext, currentRunId);
    if (claim) return { runId: currentRunId, claim, nestedRunIds: nestedRunIds.reverse() };
    nestedRunIds.push(currentRunId);
    if (!parent) return undefined;
    currentRunId = parent.runId;
    parent = parent.parentWorkflow;
  }
}

export function isStorageFencedExecution(
  requestContext: RequestContext,
  runId: string,
  parentWorkflow?: ExecutionParentWorkflow,
): boolean {
  const claim = getExecutionClaimScope(requestContext, runId, parentWorkflow)?.claim;
  return !!claim?.agentId && claim.generation !== undefined;
}

/**
 * Whether a serialized request context (as carried on evented run events)
 * holds a claim on a run that `requestContext` also claims, under a different
 * execution. Missing claims on either side count as the same execution.
 */
export function isForeignExecutionContext(eventRequestContext: unknown, requestContext: RequestContext): boolean {
  const own = requestContext.getRaw(MASTRA_DURABLE_EXECUTIONS_KEY);
  const theirs =
    eventRequestContext && typeof eventRequestContext === 'object'
      ? (eventRequestContext as Record<string, unknown>)[MASTRA_DURABLE_EXECUTIONS_KEY]
      : undefined;
  if (!own || typeof own !== 'object' || !theirs || typeof theirs !== 'object') return false;
  return Object.entries(own).some(([runId, claim]) => {
    const other = (theirs as Record<string, { executionId?: unknown } | undefined>)[runId]?.executionId;
    const mine = (claim as { executionId?: unknown } | undefined)?.executionId;
    return typeof other === 'string' && typeof mine === 'string' && other !== mine;
  });
}

export function setExecutionClaim(requestContext: RequestContext, runId: string, claim: DurableExecutionClaim): void {
  const current = requestContext.getRaw(MASTRA_DURABLE_EXECUTIONS_KEY);
  requestContext.setRaw(MASTRA_DURABLE_EXECUTIONS_KEY, {
    ...(current && typeof current === 'object' ? current : {}),
    [runId]: { ...claim },
  });
}

/**
 * The storage fence for writes `runId` makes to `domain`, or `undefined` when
 * that domain's writes are not fenced for this run.
 */
export function getRunFence(
  requestContext: RequestContext | undefined,
  runId: string,
  domain: 'workflows' | 'memory',
): RunFence | undefined {
  const claim = getExecutionClaim(requestContext, runId);
  if (claim?.generation === undefined) return undefined;
  if (domain === 'memory' && !claim.memoryFenced) return undefined;
  return { runId, generation: claim.generation, ownerId: claim.executionId };
}

/** Run `operation`, retrying a backend error once before treating ownership as unverified. */
async function retryOnce<T>(operation: () => Promise<T>, details: ExecutionDetails): Promise<T> {
  try {
    return await operation();
  } catch {
    await sleep(VERIFY_RETRY_DELAY_MS);
    try {
      return await operation();
    } catch (cause) {
      throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details, cause);
    }
  }
}

type ClaimAttempt = {
  claimed: boolean;
  generation?: number;
  holder?: string;
  /** When the holder's claim lapses, on the store's clock. Unknown for pubsub leases. */
  leaseExpiresAt?: Date | null;
  /** For a refused recovery: what showed the run is still live. */
  liveBy?: 'claim' | 'thread-lease';
};

/**
 * Liveness of a run that has no ownership claim, such as one started by a
 * version that predates run ownership.
 */
export interface UntrackedRunLiveness {
  isLive(): Promise<boolean>;
  /** Upper bound on how long the signal behind `isLive` stays up after the run dies. */
  ttlMs: number;
}

type RenewalResult = { renewed: true; leaseExpiresAt?: Date | null } | { renewed: false; released: boolean };

/** Where a run's ownership lives. One instance per run. */
interface OwnershipBackend {
  /** Whether a claim lapses unless renewed. */
  readonly expires: boolean;
  /** How many times a takeover may retry after the holder changed under it. */
  readonly takeoverAttempts: number;
  tryAcquire(executionId: string): Promise<ClaimAttempt>;
  tryTakeover(executionId: string): Promise<ClaimAttempt>;
  /**
   * Claim the run only if nothing shows it is live: no live claim, and, for a
   * run without a claim, no live `untracked` signal. Never supersedes.
   */
  tryRecover(executionId: string, untracked?: UntrackedRunLiveness): Promise<ClaimAttempt>;
  /** Throws a {@link DurableExecutionFenceError} unless `claim` still owns the run. */
  verify(claim: DurableExecutionClaim, details: ExecutionDetails): Promise<void>;
  /** Read-only active ownership observation by a worker, never a renewal. */
  observe(claim: DurableExecutionClaim, details: ExecutionDetails): Promise<void>;
  /**
   * Extend `claim`. `renewed: false` once the claim was released or another execution owns the run; throws on
   * backend errors. `leaseExpiresAt` is the new expiry on the store's clock, when the backend reports one.
   * `released` is true when the backend shows `claim` itself released the run and nobody claimed it since.
   */
  renew(claim: DurableExecutionClaim): Promise<RenewalResult>;
  /** Whether another execution claimed the run after `claim`. Throws on backend errors. */
  isSuperseded(claim: DurableExecutionClaim): Promise<boolean>;
  /**
   * Release `claim`. Resolves true when the backend confirmed `claim` still held the run as it released it, so no
   * other execution had claimed the run before then; false when it could not confirm that.
   */
  release(claim: DurableExecutionClaim): Promise<boolean>;
  /**
   * Release `claim` so the run can be recovered at once, and make storage
   * reject its remaining writes. Returns the claim that superseded it, when
   * ownership lives in storage and `claim` was still current.
   */
  abandon(
    claim: DurableExecutionClaim,
    whileOwned?: (successor?: RunFence) => Promise<void>,
  ): Promise<RunFence | undefined>;
}

function leaseBackend(provider: LeaseProvider, agentId: string, runId: string): OwnershipBackend {
  const key = executionLeaseKey(agentId, runId);
  return {
    expires: provider !== NoopLeaseProvider,
    // The holder may release between the read and the transfer; retrying acquires it.
    takeoverAttempts: TAKEOVER_ATTEMPTS,
    async tryAcquire(executionId) {
      const result = await provider.acquireLease(key, executionId, EXECUTION_LEASE_TTL_MS);
      return { claimed: result.acquired, holder: result.owner };
    },
    async tryTakeover(executionId) {
      const holder = await provider.getLeaseOwner(key);
      const claimed = holder
        ? await provider.transferLease(key, holder, executionId, EXECUTION_LEASE_TTL_MS)
        : (await provider.acquireLease(key, executionId, EXECUTION_LEASE_TTL_MS)).acquired;
      return { claimed, holder };
    },
    // A lease can't tell a released claim from one that never existed, so any
    // run without a holder also gets the untracked check.
    async tryRecover(executionId, untracked) {
      const holder = await provider.getLeaseOwner(key);
      if (holder) return { claimed: false, holder, liveBy: 'claim' };
      if (await untracked?.isLive()) return { claimed: false, liveBy: 'thread-lease' };
      const result = await provider.acquireLease(key, executionId, EXECUTION_LEASE_TTL_MS);
      return { claimed: result.acquired, holder: result.owner, liveBy: 'claim' };
    },
    async verify(claim, details) {
      const renewed = await retryOnce(
        () => provider.renewLease(key, claim.executionId, EXECUTION_LEASE_TTL_MS),
        details,
      );
      if (!renewed) throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
    },
    async observe(claim, details) {
      if (provider === NoopLeaseProvider) return;
      const owner = await provider.getLeaseOwner(key);
      if (owner !== claim.executionId) {
        throw new DurableExecutionFenceError(
          owner === undefined ? EXECUTION_UNVERIFIED_ERROR_ID : EXECUTION_SUPERSEDED_ERROR_ID,
          details,
        );
      }
    },
    // A released lease is gone, so a failed renewal can't tell a release from a takeover.
    renew: async claim =>
      (await provider.renewLease(key, claim.executionId, EXECUTION_LEASE_TTL_MS))
        ? { renewed: true }
        : { renewed: false, released: false },
    async isSuperseded(claim) {
      const owner = await provider.getLeaseOwner(key);
      return owner !== undefined && owner !== claim.executionId;
    },
    // `releaseLease` does not report whether it released anything, so a release never confirms the claim still held
    // the run, and a late failed renewal still counts as a loss.
    async release(claim) {
      await provider.releaseLease(key, claim.executionId);
      return false;
    },
    // A lease has no generation to move past: releasing is all it can do.
    async abandon(claim, whileOwned) {
      try {
        await whileOwned?.();
      } finally {
        await provider.releaseLease(key, claim.executionId);
      }
      return undefined;
    },
  };
}

function storageBackend(store: WorkflowsStorage, runId: string): OwnershipBackend {
  const fence = (claim: DurableExecutionClaim): RunFence => ({
    runId,
    generation: claim.generation!,
    ownerId: claim.executionId,
  });
  const attempt = ({ acquired, record }: Awaited<ReturnType<WorkflowsStorage['claimRunOwnership']>>): ClaimAttempt => ({
    claimed: acquired,
    generation: acquired ? record.generation : undefined,
    holder: record?.ownerId ?? undefined,
    leaseExpiresAt: record?.leaseExpiresAt,
  });
  return {
    expires: true,
    // A release keeps the generation, so a pinned claim only misses when another
    // execution claimed the run in between. That claimant wins; don't supersede it.
    takeoverAttempts: 1,
    async tryAcquire(executionId) {
      return attempt(await store.claimRunOwnership({ runId, ownerId: executionId, leaseMs: EXECUTION_LEASE_TTL_MS }));
    },
    async tryTakeover(executionId) {
      const current = await store.getRunOwnership({ runId });
      return attempt(
        await store.claimRunOwnership({
          runId,
          ownerId: executionId,
          leaseMs: EXECUTION_LEASE_TTL_MS,
          force: true,
          expectedGeneration: current?.generation ?? 0,
        }),
      );
    },
    // Pinned to the generation that was inspected: a claim made in between
    // fails here and is reported as that claimant's.
    async tryRecover(executionId, untracked) {
      const current = await store.getRunOwnership({ runId });
      if (current?.live) return { ...attempt({ acquired: false, record: current }), liveBy: 'claim' };
      if (!current && (await untracked?.isLive())) return { claimed: false, liveBy: 'thread-lease' };
      const result = await store.claimRunOwnership({
        runId,
        ownerId: executionId,
        leaseMs: EXECUTION_LEASE_TTL_MS,
        expectedGeneration: current?.generation ?? 0,
      });
      return { ...attempt(result), liveBy: 'claim' };
    },
    // A read, not a renewal: the heartbeat extends the claim, and the fence on
    // every write rejects a claim that was superseded after this check. Like a
    // renewal, it fails once the claim was released: storage still accepts the
    // released claim's late writes, but the execution no longer drives the run.
    async verify(claim, details) {
      const record = await retryOnce(() => store.getRunOwnership({ runId }), details);
      if (!record?.leaseExpiresAt || !matchesRunFence(record, fence(claim))) {
        throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
      }
    },
    async observe(claim, details) {
      const record = await store.getRunOwnership({ runId });
      if (record && !matchesRunFence(record, fence(claim))) {
        throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
      }
      if (!record?.live) throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
    },
    // A failed renewal reports the run's record. A claim keeps its owner and generation when released, and any later
    // claim raises the generation, so a record still naming `claim` with no lease means `claim` was released.
    async renew(claim) {
      const result = await store.renewRunOwnership({ ...fence(claim), leaseMs: EXECUTION_LEASE_TTL_MS });
      // Some adapters build a renewed result's `record` with `!` from a read that can miss, so it may still be null.
      if (result.renewed) return { renewed: true, leaseExpiresAt: result.record?.leaseExpiresAt };
      const { record } = result;
      return { renewed: false, released: !!record && matchesRunFence(record, fence(claim)) && !record.leaseExpiresAt };
    },
    // Release keeps the record, so a missing one means the store lost it:
    // the holder is unknown.
    async isSuperseded(claim) {
      const record = await store.getRunOwnership({ runId });
      return !record || record.generation !== claim.generation;
    },
    // Matches owner and generation atomically: false once another execution claimed the run.
    async release(claim) {
      return store.releaseRunOwnership(fence(claim));
    },
    // Releasing alone keeps accepting the claim's writes until the next claim.
    // Claiming under a fresh owner first moves the generation past them; the
    // pinned generation leaves a claim made in between to its claimant.
    async abandon(claim, whileOwned) {
      const successor = await store.claimRunOwnership({
        runId,
        ownerId: crypto.randomUUID(),
        leaseMs: EXECUTION_LEASE_TTL_MS,
        force: true,
        expectedGeneration: claim.generation,
      });
      if (!successor.acquired) return undefined;
      const successorFence: RunFence = {
        runId,
        generation: successor.record.generation,
        ownerId: successor.record.ownerId,
      };
      try {
        await whileOwned?.(successorFence);
      } finally {
        await store.releaseRunOwnership(successorFence);
      }
      return successorFence;
    },
  };
}

export type ExecutionSettlement = 'owned' | 'orphaned' | 'superseded';

export const DURABLE_PARTICIPANT_FENCES = createRunScopeKey<Map<string, ExecutionFence>>('durable-participant-fences');
const fencesByExecutionId = new Map<string, ExecutionFence>();
const activeFenceByRunId = new Map<string, ExecutionFence>();
/**
 * Fences whose heartbeat is running or has a renewal in flight, by claim. A coordinator and its participants in one
 * process share a claim, so a release by any of them reaches the others' late renewals. The key names the run and the
 * generation as well as the execution, so a release only ever reaches fences of the claim it released.
 */
const renewingFencesByClaim = new Map<string, Set<ExecutionFence>>();

/** Identifies one claim on one run. Storage raises the generation on every claim; a lease claim has a fresh id. */
function claimKey(runId: string, claim: DurableExecutionClaim): string {
  return [runId, claim.executionId, claim.generation ?? ''].join('\u0000');
}

/**
 * One execution's claim on a durable run. Inside {@link ExecutionFence.run},
 * it is the {@link RunFenceScope} that fences every write the execution makes
 * to the run's workflows and memory stores.
 */
export class ExecutionFence implements RunFenceScope {
  readonly executionId: string;
  readonly agentId: string;
  readonly runId: string;
  /** Storage claim generation. Absent when ownership is a pubsub lease. */
  readonly generation?: number;
  readonly #backend: OwnershipBackend;
  readonly #logger?: IMastraLogger;
  /** The workflows store holding the claim, when ownership lives in storage. */
  readonly #workflowsStore?: WorkflowsStorage;
  #memoryStore?: MemoryStorage;
  /** Workflow runs the evented engine nests under this run, each under its own runId. */
  readonly #nestedRunIds = new Set<string>();
  /**
   * Whether {@link fenceFor} hands out the fence. An owned settlement disarms
   * it so the execution's late background writes stay unfenced, as before
   * fencing existed. A lost execution stays armed: its late writes are rejected.
   * So does one that settled in an outage, since another may have taken the run.
   */
  #armed = true;
  #settledInOutage = false;
  /** See {@link ExecutionFence.claim}. */
  readonly #survivesOutage: boolean;
  #lossListeners: Array<(error: DurableExecutionFenceError) => void> = [];
  #lossError?: DurableExecutionFenceError;
  /** Another execution was seen claiming the run after this one lost it. */
  #takenOver = false;
  #leaseExpiresAt: number;
  #heartbeat?: ReturnType<typeof setInterval>;
  #renewalInFlight = false;
  /**
   * Set when this execution starts releasing its claim, here or in another fence of the same execution. Resolves true
   * once the backend confirmed, for any of those releases, that the claim still held the run as it was released, and
   * false while none did. A renewal sent before the release can reach the backend after it and come back unrenewed;
   * only that confirmation shows nobody took the run over first. A renewal that succeeded always counts: it reached
   * the backend while the claim was still held.
   */
  #ownRelease = new ReleaseAnswers();
  /**
   * Set when this process starts releasing the claim as abandoned. Resolves true once one of those releases was
   * confirmed: nothing will settle the run, so an unsettled fence gets no grace. A release that failed or found the
   * claim already released leaves the grace for a later release of the claim.
   */
  #abandonedRelease = new ReleaseAnswers();
  /** The grace for a release of this claim is spent: a renewal already found it released before this fence settled. */
  #releaseSeen = false;
  #settlement?: Promise<ExecutionSettlement>;
  #detached = false;
  #settledAs?: ExecutionSettlement;
  #resolveSettled!: () => void;
  /** Resolves once {@link settle} has finished and the claim is released or left to its new holder. */
  readonly whenSettled: Promise<void>;
  /** Set only by the winning total-deadline settlement, for late stream readers. */
  deadlineError?: Error;

  private constructor(args: {
    backend: OwnershipBackend;
    workflowsStore?: WorkflowsStorage;
    agentId: string;
    runId: string;
    executionId: string;
    generation?: number;
    leaseExpiresAt: number;
    logger?: IMastraLogger;
    survivesOutage?: boolean;
  }) {
    this.#backend = args.backend;
    this.#survivesOutage = args.survivesOutage ?? false;
    this.#workflowsStore = args.workflowsStore;
    this.agentId = args.agentId;
    this.runId = args.runId;
    this.executionId = args.executionId;
    this.generation = args.generation;
    this.#leaseExpiresAt = args.leaseExpiresAt;
    this.#logger = args.logger;
    this.whenSettled = new Promise(resolve => {
      this.#resolveSettled = resolve;
    });
  }

  /**
   * Claim the run.
   *
   * - `acquire` (stream/generate/resume) fails with
   *   `DURABLE_AGENT_EXECUTION_CONFLICT` while another execution holds it.
   * - `recover` (recover) claims a run nobody holds, and fails with
   *   `DURABLE_AGENT_RUN_ACTIVE` while the run is live: it has a live claim,
   *   or it has none and `untrackedRun` reports it live.
   * - `takeover` (recover with `force`) moves the claim from its current
   *   holder to this execution immediately, superseding it.
   *
   * Ownership lives in `workflowsStore` when it supports run fencing, and in
   * `leaseProvider` otherwise.
   */
  static async claim(args: {
    leaseProvider: LeaseProvider;
    workflowsStore?: WorkflowsStorage;
    agentId: string;
    runId: string;
    mode: 'acquire' | 'recover' | 'takeover';
    untrackedRun?: UntrackedRunLiveness;
    logger?: IMastraLogger;
    /** Asked before each new try of `acquire`. `false` ends the grace period at once. */
    keepTrying?: () => Promise<boolean>;
    /**
     * For a run that nobody can recover: it is only lost once storage says that another execution took it over, however
     * long storage can't be reached.
     */
    survivesOutage?: boolean;
  }): Promise<ExecutionFence> {
    const { agentId, runId, mode } = args;
    const workflowsStore = (await supportsRunFencing(args.workflowsStore)) ? args.workflowsStore : undefined;
    const backend = workflowsStore
      ? storageBackend(workflowsStore, runId)
      : leaseBackend(args.leaseProvider, agentId, runId);
    const executionId = crypto.randomUUID();

    let attempt: ClaimAttempt = { claimed: false };
    let attemptStartedAt = Date.now();
    if (mode === 'acquire') {
      // The previous execution of this run may still be settling after its
      // caller already saw it suspend or finish (the evented engine resolves
      // before its background settle; another process releases a moment
      // after publishing). Give it a short grace period before conflicting.
      const deadline = Date.now() + EXECUTION_CLAIM_WAIT_MS;
      for (;;) {
        attemptStartedAt = Date.now();
        attempt = await backend.tryAcquire(executionId);
        if (attempt.claimed || Date.now() >= deadline) break;

        const givesUp = args.keepTrying && !(await args.keepTrying());
        if (givesUp) break;
        const local = activeFenceByRunId.get(runId);
        const wait = Math.min(CLAIM_POLL_INTERVAL_MS, deadline - Date.now());
        await (local ? Promise.race([local.whenSettled, sleep(wait)]) : sleep(wait));
      }
    } else if (mode === 'recover') {
      attempt = await backend.tryRecover(executionId, args.untrackedRun);
    } else {
      for (let tries = 0; tries < backend.takeoverAttempts && !attempt.claimed; tries++) {
        attemptStartedAt = Date.now();
        attempt = await backend.tryTakeover(executionId);
      }
    }

    if (!attempt.claimed && mode === 'recover') {
      throw runActiveError({ agentId, runId, attempt, untrackedRun: args.untrackedRun });
    }
    if (!attempt.claimed) {
      throw new MastraError({
        id: EXECUTION_CONFLICT_ERROR_ID,
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.USER,
        text:
          mode === 'acquire'
            ? `Run ${runId} is already being executed. Wait for it to finish, or, for a durable agent, call recover(runId, { force: true }) to take it over.`
            : `Durable run ${runId}: another execution claimed it while this one was taking it over.`,
        details: { agentId, runId, ...(attempt.holder ? { holder: attempt.holder } : {}) },
      });
    }

    const fence = new ExecutionFence({
      backend,
      workflowsStore,
      agentId,
      runId,
      executionId,
      generation: attempt.generation,
      leaseExpiresAt: attemptStartedAt + EXECUTION_LEASE_TTL_MS,
      logger: args.logger,
      survivesOutage: args.survivesOutage,
    });
    fencesByExecutionId.set(executionId, fence);
    activeFenceByRunId.set(runId, fence);
    if (backend.expires) fence.#startHeartbeat();
    return fence;
  }

  /**
   * Release only the captured claim; a successor is never affected. `settled`: the run's root settled, so a renewal
   * this process's fences of the execution still have in flight is answered by the release, not a takeover.
   * `abandoned`: nothing settled the run, and a live coordinator must see the loss.
   */
  static async releaseSharedClaim(
    mastra: Mastra,
    runId: string,
    claim: DurableExecutionClaim,
    reason: 'settled' | 'abandoned',
  ): Promise<void> {
    if (!claim.agentId) return;
    const backend = await resolveRemoteBackend(mastra, claim.agentId, runId, claim);
    if (!backend) return;
    const key = claimKey(runId, claim);
    const released = backend.release(claim);
    if (reason === 'settled') ExecutionFence.#noteOwnRelease(key, released);
    else ExecutionFence.#noteAbandonedRelease(key, released);
    await released;
  }

  /**
   * Tell the fences of the claim at `key` that are still renewing that this process is releasing that claim as
   * abandoned. Only a confirmed release takes their grace: nothing will settle the run, so their next failed renewal
   * is the loss.
   */
  static #noteAbandonedRelease(key: string, released: Promise<boolean>): void {
    const confirmed = released.catch(() => false);
    for (const fence of renewingFencesByClaim.get(key) ?? []) {
      fence.#abandonedRelease.add(confirmed);
    }
  }

  /**
   * Tell the fences of the claim at `key` that are still renewing that the execution is releasing that claim.
   * `releasing` is the fence making the release, which records it itself. The others keep renewing: one that has not
   * settled by its next renewal never heard the run's terminal event, and that renewal reports the loss.
   */
  static #noteOwnRelease(key: string, released: Promise<boolean>, releasing?: ExecutionFence): void {
    const confirmed = released.catch(() => false);
    for (const fence of renewingFencesByClaim.get(key) ?? []) {
      if (fence !== releasing) fence.#noteReleaseStarted(confirmed);
    }
  }

  /** Join an existing claim without acquiring ownership or advancing its generation. */
  static async follow(
    mastra: Mastra,
    runId: string,
    claim: DurableExecutionClaim,
  ): Promise<ExecutionFence | undefined> {
    if (!claim.agentId) return undefined;
    const executionBackend = await resolveRemoteBackend(mastra, claim.agentId, runId, claim);
    if (!executionBackend) return undefined;
    const details = { agentId: claim.agentId, runId, executionId: claim.executionId };
    const threadId = claim.threadId;
    const lease = threadId
      ? ([mastra.pubsub, runId, threadId, claim.resourceId, claim.generation, claim.executionId] as const)
      : undefined;
    let heartbeatRenewal: Promise<void> | undefined;
    let participant: ExecutionFence | undefined;
    const verifyCurrent = async () => {
      await executionBackend.verify(claim, details);
      if (participant?.isLost()) throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
    };
    const checkThread = async (threadLease: NonNullable<typeof lease>, heartbeatWorker?: ExecutionFence) => {
      const stopped = () => heartbeatWorker && (!heartbeatWorker.#heartbeat || heartbeatWorker.isLost());
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const check = async () => {
        let renewed: boolean;
        try {
          renewed = await agentThreadStreamRuntime.renewDurableThreadLease(...threadLease);
        } catch (error) {
          if (agentThreadStreamRuntime.isThreadLeaseBackendUnavailableToAll(mastra.pubsub, error)) return true;
          throw error;
        }
        if (renewed) return true;
        if (timedOut || stopped()) return undefined;
        await verifyCurrent();
        if (timedOut || stopped()) return undefined;
        let acquired: boolean;
        try {
          acquired = await agentThreadStreamRuntime.reclaimDurableThreadLease(...threadLease);
        } catch (error) {
          if (agentThreadStreamRuntime.isThreadLeaseBackendUnavailableToAll(mastra.pubsub, error)) return true;
          throw error;
        }
        if (acquired) {
          try {
            await verifyCurrent();
          } catch (error) {
            // Even a late grant must not leave an old generation holding the thread.
            if (error instanceof DurableExecutionFenceError && error.id === EXECUTION_SUPERSEDED_ERROR_ID) {
              void (async () => {
                const store = await mastra.getStorage()?.getStore('workflows');
                const snapshot = await store?.loadWorkflowSnapshot({
                  workflowName: DurableStepIds.AGENTIC_LOOP,
                  runId,
                });
                // A suspension releases the execution claim but retains its thread lease.
                const parked = snapshot?.status === 'suspended' || snapshot?.status === 'waiting';
                if (!parked || (await executionBackend.isSuperseded(claim))) {
                  await agentThreadStreamRuntime.releaseDurableThreadLease(...threadLease);
                }
              })().catch(() => {});
            }
            throw error;
          }
        } else if (heartbeatWorker) {
          if (timedOut || stopped()) return undefined;
          // A failed reclaim alone does not identify a different run.
          const [pubsub, , threadId, resourceId] = threadLease;
          if (
            !(await agentThreadStreamRuntime.isDurableThreadLeaseHeldByAnotherRun(pubsub, runId, threadId, resourceId))
          ) {
            return undefined;
          }
        }
        return acquired;
      };
      try {
        return await Promise.race([
          check(),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(undefined);
            }, EXECUTION_LEASE_RENEW_INTERVAL_MS);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const backend: OwnershipBackend = {
      ...executionBackend,
      verify: async () => {
        await verifyCurrent();
        if (!lease || claim.generation === undefined) return;
        for (;;) {
          const held = await checkThread(lease);
          await verifyCurrent();
          if (held === true) return;
          if (held === false) {
            // Another run owns the thread. Release only this claim so the API's ownership watch reports an error.
            void ExecutionFence.releaseSharedClaim(mastra, runId, claim, 'abandoned').catch(() => {});
            throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
          }
          // Silence is not a takeover. Keep storage renewal independent and retry before admitting work.
          await sleep(VERIFY_RETRY_DELAY_MS);
          await verifyCurrent();
        }
      },
      renew: async current => {
        const result = await executionBackend.renew(current);
        if (!result.renewed) {
          if (claim.generation === undefined && !(await executionBackend.isSuperseded(current))) {
            throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, {
              agentId: claim.agentId!,
              runId,
              executionId: claim.executionId,
            });
          }
          return result;
        }
        if (lease) {
          if (claim.generation === undefined) {
            if (!(await agentThreadStreamRuntime.renewDurableThreadLease(...lease))) {
              throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
            }
          } else if (participant && !heartbeatRenewal) {
            // Use the same bounded reclaim as work admission without delaying the storage heartbeat.
            const worker = participant;
            heartbeatRenewal = checkThread(lease, worker)
              .then(async held => {
                if (held !== false || !worker.#heartbeat || worker.isLost()) return;
                worker.#markLost(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details));
                await ExecutionFence.releaseSharedClaim(mastra, runId, claim, 'abandoned');
              })
              .catch(() => {})
              .finally(() => (heartbeatRenewal = undefined));
          }
        }
        return result;
      },
    };
    const startedAt = Date.now();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if ((await backend.renew(claim)).renewed) return true;
          if (claim.generation !== undefined) {
            const store = await mastra.getStorage()?.getStore('workflows');
            const record = await store?.getRunOwnership({ runId });
            if (
              !record ||
              (record.ownerId === claim.executionId &&
                record.generation === claim.generation &&
                record.leaseExpiresAt !== null)
            ) {
              throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
            }
          }
          throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
        })(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details)),
            EXECUTION_LEASE_TTL_MS,
          );
          deadline.unref?.();
        }),
      ]);
      if (Date.now() >= startedAt + EXECUTION_LEASE_TTL_MS) {
        throw new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, details);
      }
    } finally {
      if (deadline) clearTimeout(deadline);
    }
    const fence = (participant = new ExecutionFence({
      ...details,
      backend,
      generation: claim.generation,
      workflowsStore: await mastra.getStorage()?.getStore('workflows'),
      leaseExpiresAt: startedAt + EXECUTION_LEASE_TTL_MS,
      logger: mastra.getLogger(),
    }));
    if (claim.memoryFenced) await fence.coverMemory(await mastra.getStorage()?.getStore('memory'));
    if (backend.expires) fence.#startHeartbeat();
    return fence;
  }

  /**
   * The unsettled execution this process is running for `runId`, if any.
   */
  static getLocalActive(runId: string): ExecutionFence | undefined {
    return activeFenceByRunId.get(runId);
  }

  /** Whether this process works on `runId`, and goes on although its claim may have expired in an outage. */
  static isSurvivingHere(runId: string): boolean {
    const fence = activeFenceByRunId.get(runId);
    return fence !== undefined && fence.#survivesOutage && !fence.#lossError;
  }

  /** The runs this process executes at this moment. */
  static localRunIds(): ReadonlySet<string> {
    return new Set(activeFenceByRunId.keys());
  }

  /** The claim to carry on the run's RequestContext. */
  get claim(): DurableExecutionClaim {
    return {
      executionId: this.executionId,
      agentId: this.agentId,
      ...(this.generation !== undefined ? { generation: this.generation } : {}),
      ...(this.#memoryStore ? { memoryFenced: true } : {}),
    };
  }

  get runFence(): RunFence | undefined {
    if (this.generation === undefined) return undefined;
    return { runId: this.runId, generation: this.generation, ownerId: this.executionId };
  }

  isLost(): boolean {
    return this.#lossError !== undefined;
  }

  get settlement(): ExecutionSettlement | undefined {
    return this.#settledAs;
  }

  /** This process stopped coordinating the run and left its settlement to the workers. */
  get detached(): boolean {
    return this.#detached;
  }

  /** An owned deadline settlement revokes writes without handing its topics to another execution. */
  ownsRunTopics(): boolean {
    return this.#settledAs === 'owned' || !this.#lossError;
  }

  /** Throw the loss error once this execution lost the run. Checks local state only. */
  throwIfLost(): void {
    if (this.#lossError) throw this.#lossError;
  }

  /**
   * Call `listener` once when this execution loses the run: a check or
   * renewal failed, or storage rejected one of its writes. Called right away
   * when the run is already lost.
   */
  onLost(listener: (error: DurableExecutionFenceError) => void): () => void {
    if (this.#lossError) listener(this.#lossError);
    else this.#lossListeners.push(listener);
    return () => {
      const index = this.#lossListeners.indexOf(listener);
      if (index !== -1) this.#lossListeners.splice(index, 1);
    };
  }

  /**
   * Run `fn` with this fence carried by every write it makes to the run's
   * workflows and memory stores, including writes from processors, tools and
   * memory that never see the fence.
   */
  run<T>(fn: () => T): T {
    return runInRunFenceScope(this, fn);
  }

  /**
   * {@link RunFenceScope.fenceFor}: covers the workflows rows of this run and
   * its nested runs, and the memory store raised to the claim.
   */
  fenceFor(store: object, runId?: string): RunFence | undefined {
    if (!this.#armed || this.generation === undefined) return undefined;
    const covered =
      store === this.#workflowsStore
        ? runId !== undefined && (runId === this.runId || this.#nestedRunIds.has(runId))
        : store === this.#memoryStore;
    return covered ? { runId: this.runId, generation: this.generation, ownerId: this.executionId } : undefined;
  }

  /** {@link RunFenceScope.coverNestedRun} */
  coverNestedRun(parentRunId: string, nestedRunId: string): void {
    if (parentRunId === this.runId || this.#nestedRunIds.has(parentRunId)) this.#nestedRunIds.add(nestedRunId);
  }

  /** {@link RunFenceScope.generationFor} */
  generationFor(runId: string): number | undefined {
    return runId === this.runId || this.#nestedRunIds.has(runId) ? this.generation : undefined;
  }

  /**
   * {@link RunFenceScope.onConflict}: storage rejected one of this execution's
   * writes, even if the writer swallowed the error. Settlement still asks the
   * workflows record whether another execution took the run.
   */
  onConflict(fence: RunFence): void {
    if (fence.runId !== this.runId || fence.generation !== this.generation || fence.ownerId !== this.executionId) {
      return;
    }
    this.#markLost(new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, this.#details()));
  }

  /**
   * Raise the run's memory store to this claim's generation, so memory writes
   * carrying the claim are rejected once a newer claim raises it further.
   * Call before the execution writes to memory. A no-op for lease-backed
   * claims and for memory stores without run fencing.
   */
  async coverMemory(store: MemoryStorage | undefined): Promise<void> {
    if (this.generation === undefined || !(await supportsRunFencing(store))) return;
    if (this.#lossError) throw this.#lossError;
    const fence: RunFence = { runId: this.runId, generation: this.generation, ownerId: this.executionId };
    const raised = await retryOnce(() => store!.raiseRunFence(fence), this.#details());
    if (!raised) {
      // A newer claim already raised memory past this one. Settlement checks
      // the workflows record to tell a takeover from diverged stores.
      const error = new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, this.#details());
      this.#markLost(error);
      throw error;
    }
    this.#memoryStore = store;
  }

  /**
   * Prove this execution still owns the run before a write. Throws a
   * {@link DurableExecutionFenceError} once ownership is lost; a lost fence
   * never recovers.
   */
  async verify(): Promise<void> {
    if (this.#lossError) throw this.#lossError;
    const startedAt = Date.now();
    try {
      await this.#backend.verify(this.claim, this.#details());
    } catch (error) {
      if (this.#isOutage(error)) throw error;
      this.#markLost(error as DurableExecutionFenceError);
      if ((error as DurableExecutionFenceError).id === EXECUTION_SUPERSEDED_ERROR_ID) await this.#noteTakeover();
      throw error;
    }
    // A lease backend renews on verify; a storage read leaves expiry to the heartbeat.
    if (this.generation === undefined) this.#leaseExpiresAt = startedAt + EXECUTION_LEASE_TTL_MS;
  }

  /**
   * {@link verify} for writes that may land after settlement, such as a
   * background task's result or suspension: refuses only once another
   * execution claimed the run. A released or lapsed claim still passes, as
   * storage accepts the claim's writes until the next claim, and the write's
   * own fence ({@link runFencedToClaim}) rejects it once a successor raised
   * memory. Never waits for a release in flight.
   *
   * Only storage-backed claims get this rule: their generation tells a
   * released claim from one a successor claimed, released or not. A lease
   * keeps no record once released, so an empty lease can't tell this claim's
   * release from a successor that claimed and released it since, and nothing
   * fences the write behind it. A lease-backed claim always gets {@link verify}.
   */
  async verifyNotSuperseded(): Promise<void> {
    if (this.generation === undefined) return this.verify();
    const details = this.#details();
    const superseded = this.#takenOver || (await retryOnce(() => this.#backend.isSuperseded(this.claim), details));
    // A takeover the heartbeat saw while the read was on its way also refuses.
    if (superseded || this.#takenOver) {
      const error = new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
      this.#takenOver = true;
      this.#markLost(error);
      throw error;
    }
  }

  stopHeartbeat(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#stopTrackingIfQuiet();
  }

  /**
   * Forget this fence once its heartbeat can no longer report on the claim. A lost fence is forgotten at once, even with
   * a renewal still pending: loss is final, and a renewal that never answers would otherwise keep it tracked forever.
   */
  #stopTrackingIfQuiet(): void {
    if (this.#heartbeat || (this.#renewalInFlight && !this.#lossError)) return;
    const key = claimKey(this.runId, this.claim);
    const fences = renewingFencesByClaim.get(key);
    fences?.delete(this);
    if (fences?.size === 0) renewingFencesByClaim.delete(key);
  }

  /** Cancel only this worker's invocations, keeping the shared claim valid for survivors. */
  interruptParticipant(): void {
    this.#markLost(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, this.#details()));
  }

  /**
   * End this execution exactly once and release the claim unless another
   * execution holds it. `whileOwned` (the terminal writes) runs only when the
   * execution still owns the run. Later calls resolve to the first settlement
   * without running their `whileOwned`.
   *
   * Release keeps the owner record, so a write the execution makes after
   * settling is still rejected once a newer claim exists. An owned execution
   * stops fencing its writes after settling, leaving late background work to
   * land as it did before fencing. With `interrupt`, the old claim is fenced
   * out before terminal writes run under a temporary replacement claim.
   *
   * - `owned`: ownership verified; `whileOwned` ran.
   * - `orphaned`: ownership could not be verified, but nobody else claimed
   *   the run, so the failure can still be reported to this execution's caller.
   * - `superseded`: another execution holds the run (or its holder is
   *   unknown); nothing may be written on its topic or rows.
   */
  settle(whileOwned: () => Promise<void>, interrupt = false): Promise<ExecutionSettlement> {
    if (this.#settlement) return this.#settlement.catch(() => this.#settledAs!);
    this.#settlement = this.#settle(whileOwned, interrupt);
    return this.#settlement;
  }

  async #settle(whileOwned: () => Promise<void>, interrupt: boolean): Promise<ExecutionSettlement> {
    this.stopHeartbeat();
    this.#settledAs = await this.#classifySettlement();
    try {
      if (
        this.#settledAs === 'owned' ||
        (interrupt && this.#settledAs === 'orphaned' && this.generation !== undefined)
      ) {
        if (interrupt) {
          this.#markLost(new DurableExecutionFenceError(EXECUTION_ABANDONED_ERROR_ID, this.#details()));
          let wrote = false;
          await this.#abandonClaim(async successor => {
            wrote = true;
            await runInRunFenceScope(
              {
                fenceFor: (store, runId) => (this.fenceFor(store, runId) && successor) || undefined,
              },
              whileOwned,
            );
          });
          this.#settledAs = wrote ? 'owned' : 'superseded';
        } else {
          await this.run(whileOwned);
        }
      }
    } finally {
      if (!interrupt) {
        if (this.#settledAs !== 'superseded') await this.#release();
        if (this.#settledAs === 'owned' && !this.#settledInOutage) this.#armed = false;
      }
      if (fencesByExecutionId.get(this.executionId) === this) fencesByExecutionId.delete(this.executionId);
      if (activeFenceByRunId.get(this.runId) === this) activeFenceByRunId.delete(this.runId);
      this.#resolveSettled();
    }
    return this.#settledAs;
  }

  /** Detach a coordinator without changing the claim shared with remote workers. */
  detach(): void {
    if (this.#settlement) return;
    this.#detached = true;
    this.stopHeartbeat();
    this.#settledAs = 'superseded';
    this.#settlement = Promise.resolve('superseded');
    if (fencesByExecutionId.get(this.executionId) === this) fencesByExecutionId.delete(this.executionId);
    if (activeFenceByRunId.get(this.runId) === this) activeFenceByRunId.delete(this.runId);
    this.#resolveSettled();
  }

  /**
   * Stop this execution without finishing the run, for a process that is
   * shutting down. The execution loses the run at once, so it aborts and
   * writes nothing more, and the claim is released so recovery can take the
   * run right away instead of waiting for it to expire. With ownership in
   * storage, the run is first claimed past this execution, so storage rejects
   * writes that were already on their way. Settles as `superseded`.
   *
   * A no-op once the execution has settled or lost the run.
   */
  async abandon(): Promise<void> {
    if (this.#settlement || this.#lossError) return;
    this.#markLost(new DurableExecutionFenceError(EXECUTION_ABANDONED_ERROR_ID, this.#details()));
    await this.#abandonClaim();
    await this.settle(async () => {});
  }

  async #abandonClaim(whileOwned?: (successor?: RunFence) => Promise<void>): Promise<void> {
    try {
      await this.#backend.abandon(this.claim, async successor => {
        try {
          if (successor && this.#memoryStore) await this.#memoryStore.raiseRunFence(successor);
          await whileOwned?.(successor);
        } finally {
          if (successor) await this.#retireMemoryFence(successor);
        }
      });
    } catch (error) {
      this.#logger?.warn?.(
        `[Agent] run ${this.runId}: failed to release the abandoned run; it can be recovered once its claim expires: ${error}`,
      );
      if (whileOwned) throw error;
    }
  }

  /** Record a release of this claim. A failed release left the claim held, so a later one can still confirm it. */
  #noteReleaseStarted(confirmed: Promise<boolean>): void {
    this.#ownRelease.add(confirmed);
  }

  /**
   * Whether this execution's own release, not a takeover, explains a renewal that came back unrenewed:
   * `recordShowsRelease` (the run's record still names this claim with no lease) or a confirmed release in this
   * process. A settled fence ignores it. An unsettled fence ignores it once, unless this process abandoned the claim.
   */
  async #releaseExplainsFailedRenewal(recordShowsRelease: boolean): Promise<boolean> {
    // One deadline for the whole decision, so waiting on both releases still takes at most one renewal interval.
    const deadline = Date.now() + EXECUTION_LEASE_RENEW_INTERVAL_MS;
    if (!recordShowsRelease && !(await releaseAnswer(this.#ownRelease.answer, deadline))) return false;
    if (this.#settlement) return true;
    if (this.#releaseSeen || (await releaseAnswer(this.#abandonedRelease.answer, deadline))) return false;
    this.#releaseSeen = true;
    return true;
  }

  async #release(): Promise<void> {
    const released = this.#backend.release(this.claim);
    this.#noteReleaseStarted(released.catch(() => false));
    ExecutionFence.#noteOwnRelease(claimKey(this.runId, this.claim), released, this);
    try {
      await released;
    } catch (error) {
      this.#logger?.warn?.(`[Agent] run ${this.runId}: failed to release the execution claim: ${error}`);
    }
    if (this.generation !== undefined) {
      await this.#retireMemoryFence({ runId: this.runId, generation: this.generation, ownerId: this.executionId });
    }
  }

  /** Mark a settled fence retired in memory so `memory.runFences` retention can prune it. */
  async #retireMemoryFence(fence: RunFence): Promise<void> {
    if (!this.#memoryStore) return;
    try {
      await this.#memoryStore.retireRunFence(fence);
    } catch (error) {
      this.#logger?.warn?.(
        `[Agent] run ${this.runId}: failed to retire the memory run fence; retention will not prune it: ${error}`,
      );
    }
  }

  async #classifySettlement(): Promise<ExecutionSettlement> {
    try {
      await this.verify();
      return 'owned';
    } catch (error) {
      // Storage still refuses the last writes if someone else took the run.
      if (this.#isOutage(error)) {
        this.#settledInOutage = true;
        return 'owned';
      }
      // Fall through: find out whether someone else took the run.
    }
    // The new owner may already have finished and released the run; a
    // takeover seen earlier still means this execution must stay silent. An
    // abandoned run belongs to whichever execution recovers it.
    if (this.#takenOver || this.#lossError?.id === EXECUTION_ABANDONED_ERROR_ID) return 'superseded';
    try {
      return (await this.#backend.isSuperseded(this.claim)) ? 'superseded' : 'orphaned';
    } catch {
      return 'superseded';
    }
  }

  #isOutage(error: unknown): boolean {
    return this.#survivesOutage && (error as DurableExecutionFenceError).id === EXECUTION_UNVERIFIED_ERROR_ID;
  }

  #details(): ExecutionDetails {
    return { agentId: this.agentId, runId: this.runId, executionId: this.executionId };
  }

  #markLost(error: DurableExecutionFenceError): void {
    if (this.#lossError) return;
    this.#lossError = error;
    this.stopHeartbeat();
    this.#logger?.warn?.(`[Agent] run ${this.runId}: ${error.message}`);
    const listeners = this.#lossListeners;
    this.#lossListeners = [];
    for (const listener of listeners) {
      try {
        listener(error);
      } catch (listenerError) {
        this.#logger?.warn?.(`[Agent] run ${this.runId}: loss listener failed: ${listenerError}`);
      }
    }
  }

  /**
   * The error to give this execution's caller once it lost the run: superseded when another execution holds the run,
   * otherwise unverified. `undefined` while the run is still held, or when this process gave the run up itself.
   */
  async callerLossError(): Promise<DurableExecutionFenceError | undefined> {
    const lost = this.#lossError;
    if (!lost || lost.id === EXECUTION_ABANDONED_ERROR_ID) return undefined;
    let superseded: boolean;
    try {
      superseded = this.#takenOver || (await this.#backend.isSuperseded(this.claim));
    } catch {
      return lost;
    }
    return new DurableExecutionFenceError(
      superseded ? EXECUTION_SUPERSEDED_ERROR_ID : EXECUTION_UNVERIFIED_ERROR_ID,
      this.#details(),
    );
  }

  async #noteTakeover(): Promise<void> {
    try {
      if (await this.#backend.isSuperseded(this.claim)) this.#takenOver = true;
    } catch {
      // Unknown holder: settlement asks again.
    }
  }

  /**
   * Keep the claim alive between write checks. A `false` renewal marks the
   * fence lost, which notifies {@link onLost} listeners.
   *
   * A storage claim is judged by the store's conditional renewal, not the
   * local clock: a blocked event loop moves the clock without letting this
   * process renew, so a stall alone must not lose the run (#30669). The
   * heartbeat counts its ticks since the last confirmed renewal instead:
   * failed renewals are tolerated for a TTL's worth of ticks, and one still
   * in flight for one more TTL. A pubsub lease has no generation to tell a
   * late renewal from a later holder's, so it keeps the local deadline, and
   * its backend errors are tolerated until then. A failed renewal can be caused
   * by this execution's own release: in this process, when the backend
   * confirmed the claim still held the run as it was released (without that
   * confirmation another execution claimed the run first); in another process,
   * when the failed renewal finds the record still naming this claim with its
   * lease cleared.
   *
   * Such a release is ignored once this fence settled. An unsettled fence gets
   * until its next renewal to settle (a released run's terminal event is on
   * its way); a release nothing settles, such as an abandoned terminal or a
   * terminal event that never reached this fence's caller, is then a loss. A
   * confirmed abandoned release made in this process gets no grace. A failed
   * renewal waits at most one renewal interval for a release in flight to
   * answer, and a successful one never waits.
   */
  #startHeartbeat(): void {
    const key = claimKey(this.runId, this.claim);
    let fences = renewingFencesByClaim.get(key);
    if (!fences) renewingFencesByClaim.set(key, (fences = new Set()));
    fences.add(this);
    const storage = this.generation !== undefined;
    let unconfirmedTicks = 0;
    let lastFailure: unknown;
    this.#heartbeat = setInterval(() => {
      if (this.#settlement || this.#lossError) return;
      if (storage) {
        // A storage renewal queued behind other writes can still extend this generation's lease, and a takeover
        // makes it return false, so one in flight gets a longer allowance.
        unconfirmedTicks++;
        const limit = this.#renewalInFlight ? STORAGE_PENDING_RENEWAL_TICKS : STORAGE_FAILED_RENEWAL_TICKS;
        if (unconfirmedTicks >= limit && this.#survivesOutage) {
          // A renewal that never answers must not keep the next ones from being sent.
          unconfirmedTicks = 0;
          this.#renewalInFlight = false;
        } else if (unconfirmedTicks >= limit) {
          this.#markLost(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, this.#details(), lastFailure));
          return;
        }
      } else if (Date.now() >= this.#leaseExpiresAt) {
        this.#markLost(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, this.#details()));
        return;
      }
      if (this.#renewalInFlight) return;
      this.#renewalInFlight = true;
      const startedAt = Date.now();
      void this.#backend
        .renew(this.claim)
        .then(async result => {
          if (result.renewed) {
            // The claim was still held when the renewal reached the backend, whatever a release in flight will
            // answer. The lease runs at least a TTL from when the renewal was sent. A queued storage renewal ran
            // later: trust the store's expiry, less a clock skew allowance, but never past a TTL from now.
            const { leaseExpiresAt } = result;
            const reported = leaseExpiresAt
              ? Math.min(leaseExpiresAt.getTime() - STORE_CLOCK_SKEW_MS, Date.now() + EXECUTION_LEASE_TTL_MS)
              : 0;
            this.#leaseExpiresAt = Math.max(startedAt + EXECUTION_LEASE_TTL_MS, reported);
            unconfirmedTicks = 0;
            lastFailure = undefined;
            return;
          }
          if (await this.#releaseExplainsFailedRenewal(result.released)) return;
          this.#markLost(new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, this.#details()));
          return this.#noteTakeover();
        })
        .catch(async cause => {
          // A settled fence's own confirmed release explains a renewal that errored after it. The fence may still be
          // running its terminal writes, with its release not started yet, so wait up to one renewal interval for it.
          if (this.#settlement && (await releaseAnswer(this.#ownRelease.awaitAnswer()))) return;
          // An unsettled storage claim is judged by the heartbeat's tick count. A settling fence's heartbeat no
          // longer ticks, so its renewal error is judged against the lease deadline.
          if (storage && (!this.#settlement || this.#survivesOutage)) lastFailure = cause;
          else if (Date.now() >= this.#leaseExpiresAt) {
            this.#markLost(new DurableExecutionFenceError(EXECUTION_UNVERIFIED_ERROR_ID, this.#details(), cause));
            return;
          }
          this.#logger?.warn?.(`[Agent] run ${this.runId}: execution lease renewal failed, retrying: ${cause}`);
        })
        .finally(() => {
          this.#renewalInFlight = false;
          this.#stopTrackingIfQuiet();
        });
    }, EXECUTION_LEASE_RENEW_INTERVAL_MS);
    this.#heartbeat.unref?.();
  }
}

/**
 * Watch for this process's execution of `runId` losing the run, and report it with the error its caller should see.
 * A finishing worker releases the claim right after publishing its finish, so the loss is only reported if no finish
 * stopped the watch within a renewal interval.
 */
export function watchExecutionLoss(
  requestContext: RequestContext,
  runId: string,
  onLost: (error: DurableExecutionFenceError) => void,
): () => void {
  const claim = getExecutionClaim(requestContext, runId);
  const fence = claim ? fencesByExecutionId.get(claim.executionId) : undefined;
  if (!fence || fence.runId !== runId) return () => {};
  let watching = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopListening = fence.onLost(() => {
    timer = setTimeout(() => {
      void fence.callerLossError().then(error => {
        if (watching && error) onLost(error);
      });
    }, EXECUTION_LEASE_RENEW_INTERVAL_MS);
  });
  return () => {
    watching = false;
    stopListening();
    if (timer) clearTimeout(timer);
  };
}

/**
 * `pubsub` as seen by the execution holding `fence`. Once the execution
 * loses the run, its publishes are dropped: the run's topics are shared with
 * the new owner's consumers. Every call runs outside the run's fence scope,
 * so connections and subscriptions opened lazily here never carry the run's
 * fence into deliveries for other runs.
 */
export function fencePubSub(pubsub: PubSub, fence: Pick<ExecutionFence, 'isLost'>): PubSub {
  return new Proxy(pubsub, {
    get(target, property) {
      if (property === executionTransport) {
        const transport: PubSub | undefined = Reflect.get(target, executionTransport);
        return transport ? fencePubSub(transport, fence) : undefined;
      }
      // A producer that rewraps this bus reads it, so its thread writes stop once this fence, or one below it, is lost.
      if (property === executionLost) {
        const inner = lostCheckOf(target);
        return () => fence.isLost() || inner?.() === true;
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'publish') {
        return (...args: unknown[]) =>
          fence.isLost() ? Promise.resolve() : runOutsideRunFenceScope(() => value.apply(target, args));
      }
      return (...args: unknown[]) => runOutsideRunFenceScope(() => value.apply(target, args));
    },
  });
}

/**
 * Test-only: forget every local execution, as a process crash would. Their
 * claims stop renewing, and executions still running keep their fence objects
 * but no longer count as local. `recover()` in the same process then treats
 * their runs as another process's: refused while a claim is live, recoverable
 * once it lapses.
 */
export function __resetExecutionFencesForTests(): void {
  for (const fence of fencesByExecutionId.values()) fence.stopHeartbeat();
  fencesByExecutionId.clear();
  activeFenceByRunId.clear();
  renewingFencesByClaim.clear();
}

/**
 * Resolve where a remote worker checks the driver's claim: the shared
 * workflows store for a storage claim, otherwise the lease backend of the
 * registered agent's pubsub, falling back to Mastra's.
 */
async function resolveRemoteBackend(
  mastra: Mastra | undefined,
  agentId: string,
  runId: string,
  claim: DurableExecutionClaim,
): Promise<OwnershipBackend | undefined> {
  if (!mastra) return undefined;
  if (claim.generation !== undefined) {
    const store = await mastra.getStorage()?.getStore('workflows');
    return (await supportsRunFencing(store)) ? storageBackend(store!, runId) : undefined;
  }
  let agentPubsub: PubSub | undefined;
  try {
    agentPubsub = (mastra.getAgentById(agentId) as { pubsub?: PubSub } | undefined)?.pubsub;
  } catch {
    agentPubsub = undefined;
  }
  const pubsub = agentPubsub ?? mastra.pubsub;
  return pubsub ? leaseBackend(resolveLeaseProvider(pubsub), agentId, runId) : undefined;
}

/**
 * Assert that the execution recorded in `requestContext` for `runId` still
 * owns the run. No-op for runs without a claim (started by code without
 * fencing). Uses the local fence when this process drives the run; otherwise
 * (a remote evented worker) checks the claim where it lives.
 */
export async function assertExecutionOwned(args: {
  runId: string;
  agentId: string;
  requestContext: RequestContext | undefined;
  mastra: Mastra | undefined;
}): Promise<void> {
  const claim = getExecutionClaim(args.requestContext, args.runId);
  if (!claim) return;

  const local =
    args.mastra?.__getRunScope(args.runId)?.get(DURABLE_PARTICIPANT_FENCES)?.get(claim.executionId) ??
    fencesByExecutionId.get(claim.executionId);
  if (local) return local.verify();

  const guard = createOwnershipGuard(args, claim);
  try {
    await guard.check();
  } finally {
    guard.dispose();
  }
}

/**
 * {@link assertExecutionOwned} for writes that may land after the execution
 * settled, such as a background task's result. Once the claim is released,
 * the write is accepted until another execution claims the run, as storage
 * accepts the released claim's writes.
 */
export async function assertExecutionNotSuperseded(args: {
  runId: string;
  agentId: string;
  requestContext: RequestContext | undefined;
  mastra: Mastra | undefined;
}): Promise<void> {
  const claim = getExecutionClaim(args.requestContext, args.runId);
  if (!claim) return;

  const local =
    args.mastra?.__getRunScope(args.runId)?.get(DURABLE_PARTICIPANT_FENCES)?.get(claim.executionId) ??
    fencesByExecutionId.get(claim.executionId);
  if (local) return local.verifyNotSuperseded();

  const backend = await resolveRemoteBackend(args.mastra, args.agentId, args.runId, claim);
  if (!backend) return;
  const details = { agentId: args.agentId, runId: args.runId, executionId: claim.executionId };
  if (await retryOnce(() => backend.isSuperseded(claim), details)) {
    throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
  }
}

/**
 * {@link assertExecutionNotSuperseded} for a claim with a storage generation,
 * {@link assertExecutionOwned} for one without. For writes that refused a
 * released claim before late writes were accepted, such as a background
 * task's suspension: only a generation tells this claim's release from
 * another execution that claimed and released the run since, and a
 * lease-backed write has no storage fence behind it (#30182).
 */
export async function assertExecutionNotSupersededInStorage(
  args: Parameters<typeof assertExecutionNotSuperseded>[0],
): Promise<void> {
  const claim = getExecutionClaim(args.requestContext, args.runId);
  if (claim?.generation === undefined) return assertExecutionOwned(args);
  return assertExecutionNotSuperseded(args);
}

/**
 * Run `fn` with its writes to `memoryStore` carrying the memory fence of the
 * claim `requestContext` holds for `runId`, also once that execution settled
 * and stopped fencing its own writes. For writes that may land after the run
 * finished, such as a background task's suspension: an ownership check before
 * the write can't see a successor that claims the run while the write is on
 * its way, but storage rejects the write once that successor raised the memory
 * fence. Runs `fn` unchanged when the claim never raised memory (lease-backed
 * claims, memory stores without run fencing). Other writes keep the fence of
 * the enclosing scope.
 */
export async function runFencedToClaim<T>(
  args: {
    requestContext: RequestContext | undefined;
    runId: string;
    /** Resolves the memory store the claim raised; called only when it raised one. */
    memoryStore: () => Promise<object | undefined>;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const fence = getRunFence(args.requestContext, args.runId, 'memory');
  const memoryStore = fence && (await args.memoryStore());
  if (!fence || !memoryStore) return fn();
  const outer = currentRunFenceScope();
  return runInRunFenceScope(
    {
      fenceFor: (store, runId) => (store === memoryStore ? fence : outer?.fenceFor(store, runId)),
      onConflict: conflict => outer?.onConflict?.(conflict),
      coverNestedRun: (parentRunId, nestedRunId) => outer?.coverNestedRun?.(parentRunId, nestedRunId),
      generationFor: runId => outer?.generationFor?.(runId),
    },
    fn,
  );
}

/**
 * Reject a superseded claim without verifying or mutating the local fence, so a late reader
 * can settle after its execution releases the claim. Does not require an active lease;
 * skips the check when no ownership backend is available.
 */
export async function assertExecutionGenerationCurrent(args: {
  runId: string;
  agentId: string;
  mastra: Mastra | undefined;
  claim: DurableExecutionClaim;
}): Promise<void> {
  const backend = await resolveRemoteBackend(args.mastra, args.agentId, args.runId, args.claim);
  if (!backend) return;
  const details = { agentId: args.agentId, runId: args.runId, executionId: args.claim.executionId };
  if (await retryOnce(() => backend.isSuperseded(args.claim), details)) {
    throw new DurableExecutionFenceError(EXECUTION_SUPERSEDED_ERROR_ID, details);
  }
}

const OWNERSHIP_GUARD = Symbol('durable-execution-ownership-guard');
type GuardHandle = { scope: RunScope; key: RunScopeKey<ExecutionOwnershipGuard> };

export function getExecutionOwnershipGuard(params: object): ExecutionOwnershipGuard | undefined {
  const handle = (params as { [OWNERSHIP_GUARD]?: GuardHandle })[OWNERSHIP_GUARD];
  return handle?.scope.get(handle.key);
}

/** Tests only: gives step params the ownership guard a fenced step would carry. */
export function __withExecutionOwnershipGuardForTests<T extends object>(params: T, guard: ExecutionOwnershipGuard): T {
  const scope = { get: () => guard } as unknown as RunScope;
  return Object.assign(params, { [OWNERSHIP_GUARD]: { scope, key: undefined } });
}

function createOwnershipGuard(
  args: { runId: string; agentId: string; mastra: Mastra | undefined },
  claim: DurableExecutionClaim,
): ExecutionOwnershipGuard {
  const local =
    args.mastra?.__getRunScope(args.runId)?.get(DURABLE_PARTICIPANT_FENCES)?.get(claim.executionId) ??
    fencesByExecutionId.get(claim.executionId);
  const details = { agentId: args.agentId, runId: args.runId, executionId: claim.executionId };
  return new ExecutionOwnershipGuard({
    details,
    subscribe: local ? listener => local.onLost(listener) : undefined,
    observe: async () => {
      if (local) return local.verify();
      const backend = await resolveRemoteBackend(args.mastra, args.agentId, args.runId, claim);
      if (backend) await backend.observe(claim, details);
    },
  });
}

type FenceableStep = { execute: (params: any) => Promise<any> };

/**
 * A cancelled run stops waiting for an ownership read: a local claim's read has no deadline, and the step handles
 * the abort itself, as it does at any other point. The read still runs, so a takeover it finds still marks the
 * fence lost. Known loss still throws.
 */
async function checkUnlessAborted(guard: ExecutionOwnershipGuard, signal: AbortSignal | undefined): Promise<void> {
  let onAbort: (() => void) | undefined;
  const aborted = signal?.aborted
    ? Promise.resolve()
    : new Promise<void>(resolve => {
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      });
  try {
    await Promise.race([guard.check(), aborted]);
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  guard.throwIfLost();
}

/**
 * Check ownership before a step starts (skipping duplicate model, tool, or
 * scorer work after a takeover) and again after it returns. The post-check
 * throws inside `execute`, so the engine records the step as failed instead
 * of persisting a `running` snapshot over the new owner's state.
 */
export function withExecutionFence<TStep extends FenceableStep>(step: TStep): TStep {
  const execute = step.execute;
  return {
    ...step,
    execute: async (params: any) => {
      // The iteration workflow's init data carries the durable run's ids;
      // `params.runId` belongs to the nested workflow run and may differ.
      const initData = params.getInitData?.() as
        | { runId?: string; agentId?: string; threadTripwire?: boolean }
        | undefined;
      const runId = initData?.runId;
      const agentId = initData?.agentId;
      const claim = runId && getExecutionClaim(params.requestContext, runId);
      if (!runId || !agentId || !claim) return execute(params);
      // The iteration state says whether an earlier iteration already wrote a tripwire part, and the step's input says
      // whether an earlier step of this iteration did (the mapping output carries what the model step and the tool
      // calls reported). A step that writes one now reports it on its output, so the loop's later steps, which may
      // run in other processes, write nothing more.
      const closedBefore =
        initData?.threadTripwire === true ||
        (params.inputData as { threadTripwire?: boolean } | undefined)?.threadTripwire === true;
      const threadState = { closed: closedBefore };
      const guard = createOwnershipGuard({ runId, agentId, mastra: params.mastra }, claim);
      const scope = params.mastra?.__createRunScope(runId) ?? createRunScope();
      const key = createRunScopeKey<ExecutionOwnershipGuard>('durable-step-ownership');
      scope.set(key, guard);
      // A worker's step creates the run's registry entry as it starts, so each check reads the signal again.
      const signal = () => getRunRegistryEntry(runId, params.mastra)?.abortSignal ?? params.abortSignal;
      try {
        await checkUnlessAborted(guard, signal());
        const pubsub = params[PUBSUB_SYMBOL] as PubSub | undefined;
        const output = await execute(
          Object.defineProperties(
            {},
            {
              // Preserve lazy workflow properties, especially the unused step writer.
              ...Object.getOwnPropertyDescriptors(params),
              [OWNERSHIP_GUARD]: { enumerable: true, value: { scope, key } },
              [PUBSUB_SYMBOL]: {
                enumerable: true,
                value:
                  pubsub &&
                  withExecutionStreamProducer(fencePubSub(pubsub, guard), {
                    runId,
                    agentId,
                    mastra: params.mastra,
                    claim,
                    threadState,
                    isLost: () => guard.isLost(),
                  }),
              },
              writer: {
                enumerable: true,
                get() {
                  const writer = params.writer;
                  return (
                    writer &&
                    new Proxy(writer, {
                      get(target, property) {
                        const value = Reflect.get(target, property, target);
                        if (typeof value !== 'function') return value;
                        if (property === 'getWriter') {
                          return () => {
                            const streamWriter = value.call(target);
                            return new Proxy(streamWriter, {
                              get(target, property) {
                                const method = Reflect.get(target, property, target);
                                if (typeof method !== 'function') return method;
                                return (...args: unknown[]) =>
                                  property === 'write' && guard.isLost()
                                    ? Promise.resolve()
                                    : method.apply(target, args);
                              },
                            });
                          };
                        }
                        return (...args: unknown[]) => (guard.isLost() ? Promise.resolve() : value.apply(target, args));
                      },
                    })
                  );
                },
              },
              setState: {
                enumerable: true,
                value:
                  params.setState &&
                  ((...args: unknown[]) => {
                    guard.throwIfLost();
                    return params.setState(...args);
                  }),
              },
            },
          ),
        );
        await checkUnlessAborted(guard, signal());
        // Carried on from the input too, so a step between the one that wrote the tripwire and the loop's next
        // iteration keeps the thread closed for the steps after it.
        if (threadState.closed && output && typeof output === 'object' && !Array.isArray(output)) {
          (output as { threadTripwire?: boolean }).threadTripwire = true;
        }
        return output;
      } catch (error) {
        guard.throwIfLost();
        throw error;
      } finally {
        guard.dispose();
        scope.delete(key);
        params.mastra?.__releaseRunScope(runId);
      }
    },
  };
}
