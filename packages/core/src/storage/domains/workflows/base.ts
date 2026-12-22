import { ErrorCategory, ErrorDomain, MastraError } from '../../../error';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '../../../workflows';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
} from '../../run-fencing';
import { runFencingNotSupportedError } from '../../run-fencing';
import type { UpdateWorkflowStateOptions, WorkflowRun, WorkflowRuns, StorageListWorkflowRunsInput } from '../../types';
import type { WorkflowStepStartGuard, WorkflowStepCompletionGuard } from '../../workflow-step-guard';
import { StorageDomain } from '../base';
import { isStateCheckpointDue } from './journal';
import type {
  StateRef,
  StateVersion,
  StoredStateColumns,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  WorkflowRunAppendHeader,
  WorkflowRunAppendResult,
  WorkflowRunHeader,
} from './journal';
import type { StatePatchOp } from './state-patch';

// Reads the default getRunOwnerships() keeps in flight, so one batch does not flood the store.
const RUN_OWNERSHIP_READ_CONCURRENCY = 8;

/** Reads of one step before a run that keeps being written to fail the read instead of retrying. */
const STEP_READ_ATTEMPTS = 5;

/**
 * The arguments of `appendWorkflowRunEntriesContinuing`: a header-less guarded append that marks
 * the stored step `continued` names as `__continuationStarted` without carrying its result.
 * With `startGuard`, `steps` holds the guarded step's record and `continued` its predecessor.
 * With `completionGuard` (a prune), `steps` is `{}` and `continued.stepId` is the guarded step,
 * whose occurrence is `completionGuard.eventId`: the prune form names no other event.
 * @experimental
 */
export type WorkflowRunContinuingAppend = {
  workflowName: string;
  runId: string;
  steps: Record<string, StepResult<any, any, any, any>>;
  statePatch?: StatePatchOp[];
  requestContext?: Record<string, any>;
  headerPatch?: UpdateWorkflowStateOptions;
  fence?: RunFence;
} & (
  | {
      /** The predecessor to mark, and the event that started the occurrence to mark. */
      continued: { stepId: string; eventId: string };
      startGuard: Omit<WorkflowStepStartGuard, 'previousStep'>;
      completionGuard?: undefined;
    }
  | {
      /** The step to mark. Its occurrence is `completionGuard.eventId`. */
      continued: { stepId: string; eventId?: never };
      completionGuard: WorkflowStepCompletionGuard & { pruneOnly: true };
      startGuard?: undefined;
    }
);

function runJournalNotSupportedError(adapter: string): MastraError {
  return new MastraError({
    id: 'STORAGE_RUN_JOURNAL_NOT_SUPPORTED',
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.USER,
    text: `${adapter} does not support storage v2 runs. Check supportsRunJournal() before calling storage v2 methods.`,
  });
}

export abstract class WorkflowsStorage extends StorageDomain {
  constructor() {
    super({
      component: 'STORAGE',
      name: 'WORKFLOWS',
    });
  }

  abstract supportsConcurrentUpdates(): boolean;

  /** Atomic occurrence checks for evented step writes and replay-safe continuation. */
  supportsWorkflowStepGuards(): boolean {
    return false;
  }

  /**
   * Whether this adapter implements run ownership: the claim/renew/release
   * operations below, and rejecting writes whose fence is no longer the run's
   * current claim, atomically with the write itself. A write's fence is its
   * `fence` argument, otherwise the one `resolveRunFence()` returns for the
   * run it writes.
   *
   * This fences workflow writes only. A run is fully fenced only when the
   * memory store it writes to supports run fencing too, which a composite
   * store taking its domains from different adapters, or an agent whose
   * memory has its own storage, does not guarantee. Otherwise an execution
   * that lost the run can no longer write here, but its messages, threads and
   * working memory still land.
   *
   * A rejected write throws a `RunFenceConflictError` itself, not wrapped in
   * another error, and writes nothing.
   *
   * Adapters that return true must pass the run-fencing conformance suite.
   * An adapter that has to probe its backend to know returns a promise, and
   * rejects when the probe fails: it must never answer false and later true.
   */
  supportsRunFencing(): boolean | Promise<boolean> {
    return false;
  }

  /**
   * Whether this adapter stores storage v2 runs (`storageVersion: 2`): a header plus
   * append-only entries, written and read by the storage v2 methods below.
   * Reads without a `storageVersion` hint must find runs of either version.
   * @experimental
   */
  supportsRunJournal(): boolean {
    return false;
  }

  /**
   * Whether `loadWorkflowRunStatus` honors `storageVersion`. Adapters without storage v2 runs only
   * hold one version, so they qualify; adapters with storage v2 runs must opt in.
   * @experimental
   */
  supportsVersionedRunStatus(): boolean {
    return !this.supportsRunJournal();
  }

  /**
   * Whether `appendWorkflowRunEntries` applies a `headerPatch` in the same write as the append.
   * Callers check it before passing one: an adapter written before the option existed ignores it.
   * Without it, append first and then call `updateWorkflowRunHeader`, as two writes.
   * @experimental
   */
  supportsAppendHeaderPatch(): boolean {
    return false;
  }

  /**
   * Claim a run for an execution. Succeeds when the run has no live owner, or
   * when `force` is set, and increments the run's generation. Lease expiry is
   * computed on the store's clock. Every claim, renewal and release sets
   * `updatedAt` from the store's clock.
   *
   * A run with no record starts at the store's clock in epoch milliseconds (at
   * least 1) rather than 1. Retention prunes ownership records and memory
   * fences independently, so a run claimed again after `workflows.runOwnership`
   * retention pruned its record must still outrank any fence or stream event
   * left from before. This relies on the store's clock not moving backward
   * between the two claims.
   *
   * Later claims increment by 1 rather than reading the clock again. A takeover
   * then depends only on the stored generation, which the atomic claim already
   * reads, so clock skew cannot affect it. The generation orders claims; it is
   * not a timestamp.
   */
  async claimRunOwnership(_args: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    throw runFencingNotSupportedError('workflows', this.constructor.name);
  }

  /**
   * Extend the lease. Succeeds only while `ownerId` and `generation` still
   * hold the run and the claim has not been released.
   */
  async renewRunOwnership(_args: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    throw runFencingNotSupportedError('workflows', this.constructor.name);
  }

  /**
   * Give up a claim by clearing its lease, so the run can be claimed without
   * `force`. The record keeps its generation and owner, and the released
   * owner's late writes are still accepted until the run is claimed again or
   * its record is pruned. Returns false if the claim was no longer current.
   */
  async releaseRunOwnership(_args: RunFence): Promise<boolean> {
    throw runFencingNotSupportedError('workflows', this.constructor.name);
  }

  /** The run's current ownership record, or null when the run has no stored record. */
  async getRunOwnership(_args: { runId: string }): Promise<RunOwnershipRecord | null> {
    throw runFencingNotSupportedError('workflows', this.constructor.name);
  }

  /**
   * The ownership records of several runs, keyed by run ID, each as
   * `getRunOwnership` returns it. Runs without a stored record are left out of
   * the map. It is a `Map` because run IDs are caller-chosen strings, such as
   * `__proto__`, that a plain object would mishandle.
   *
   * The default reads each run separately, at most 8 at once, so every adapter
   * that implements `getRunOwnership` supports it. Adapters with a batch read
   * override it with one query, or one per chunk of IDs when the backend caps
   * a request. The first failed read rejects the call.
   */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const queue = [...new Set(runIds)];

    // Each reader takes the next ID once its previous read settles, until the queue is empty.
    const next = async (): Promise<void> => {
      const runId = queue.shift();
      if (runId === undefined) {
        return;
      }

      try {
        const record = await this.getRunOwnership({ runId });
        if (record) {
          records.set(runId, record);
        }
      } catch (error) {
        // The call already rejects with this error; stop the other readers from starting new reads.
        queue.length = 0;
        throw error;
      }

      return next();
    };

    await Promise.all(Array.from({ length: Math.min(RUN_OWNERSHIP_READ_CONCURRENCY, queue.length) }, next));
    return records;
  }

  // Storage v2 runs. Adapters that return true from supportsRunJournal() implement these.

  /**
   * A storage v2 run's header, without reading its entries. Null when the run isn't stored as v2.
   * @experimental
   */
  async loadWorkflowRunHeader(_args: { workflowName: string; runId: string }): Promise<StoredWorkflowRunHeader | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * A storage v2 run's header, state and latest result per step (as `latestStepResults` rebuilds
   * them). With `successfulSteps: 'summary'`, successful steps come back as summaries
   * (`summarizeStepResult`) and are listed in `summarizedStepIds`.
   *
   * The state is rebuilt by `materializeState`: the latest `state` or `state-base` entry with every
   * later state patch applied in `seq` order. A `state-base` entry names another run's state version,
   * resolved by this same rule (`{}` when that run isn't stored).
   * @experimental
   */
  async loadWorkflowRun(_args: {
    workflowName: string;
    runId: string;
    successfulSteps: 'full' | 'summary';
  }): Promise<StoredWorkflowRun | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * The latest result of each given step of a storage v2 run (as `latestStepResults` rebuilds it),
   * among its entries up to `upToSeq` (all without it). Steps without such an entry are left out,
   * which normally includes a step written again after `upToSeq`: that write deleted its earlier
   * entries. One exception: two writes of the same step racing on the run can leave an earlier
   * entry behind (on PostgreSQL, the later write's delete doesn't see rows a writer it waited for
   * committed), and a read bounded at a seq in between then returns that step's result as of the
   * bound. So a step's presence under `upToSeq` proves only that it had a result at the bound, not
   * that it wasn't written again after it; a caller acting on the difference must tolerate a stale,
   * pre-terminal value for a rewritten step. Unbounded reads always see the step's latest entry,
   * and the step's next write deletes the leftover.
   * Null when the run isn't stored, or when `expectedLastSeq` is given and the run's `lastSeq`
   * differs from it (the run was written to since). Stores that return `runToken` must also reject
   * a differing `expectedRunToken` (the run was deleted and recreated). The identity/sequence checks
   * and the read see the same version of the run.
   * @experimental
   */
  async loadWorkflowRunSteps(_args: {
    workflowName: string;
    runId: string;
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * A storage v2 run's header together with the latest result of the given step (under `steps`,
   * left out when the step has no entry), read as one version of the run: a write landing between
   * separate header and step reads can't be half-seen. Null when the run isn't stored as v2.
   *
   * Adapters override this with a single atomic read. This default composes
   * `loadWorkflowRunHeader` and `loadWorkflowRunSteps`, reading both again when a write to the run
   * lands in between, so unlike an override it can fail while the run keeps being written to.
   * @experimental
   */
  async loadWorkflowRunStep({
    workflowName,
    runId,
    stepId,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
  }): Promise<(StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null> {
    for (let attempt = 1; ; attempt++) {
      const stored = await this.loadWorkflowRunHeader({ workflowName, runId });
      if (!stored) return null;
      const steps = await this.loadWorkflowRunSteps({
        workflowName,
        runId,
        stepIds: [stepId],
        expectedLastSeq: stored.lastSeq,
        expectedRunToken: stored.runToken,
      });
      if (steps) return { ...stored, steps };
      // Unrelated writes to the run must not spin the reader here forever.
      if (attempt === STEP_READ_ATTEMPTS) {
        throw new Error(
          `The steps of run ${runId} kept changing while they were read: ${STEP_READ_ATTEMPTS} reads were invalidated by writes. Read the run again.`,
        );
      }
    }
  }

  /**
   * Patch a storage v2 run's header. With `opts.expectedStatus`, only when the stored status
   * matches. Returns the updated header, or undefined when the run isn't stored or the status
   * didn't match.
   * @experimental
   */
  async updateWorkflowRunHeader(_args: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<StoredWorkflowRunHeader | undefined> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * Replace a storage v2 run's step entries (and step patches) with one per step, in the given
   * order, and start its state over: from `state`, or from `stateBase` with `statePatch` applied, or
   * from `{}`. Earlier state entries are kept, so a nested run built on an earlier version of this
   * run's state still reads it. Writes the header, creating the run if it isn't stored. Returns the
   * run's `lastSeq`, or null when `expectedStatus`, `expectedLastTriggerEventId`, `requireStoredRun`
   * or `expectedRunToken` rejected the write (see `appendWorkflowRunEntries` and
   * `persistWorkflowSnapshot`). With `expectedRunToken`, a stored run whose `runToken` differs (the
   * run that was read was deleted and its id reused) is left as is. Stores that return `runToken`
   * honor it atomically with the write.
   * Throws when `stateBase` names a version that isn't stored (its run was deleted, or a checkpoint
   * of it dropped that version), rather than starting the run's state from `{}`, or one past its
   * run's `lastSeq` (not written yet): a run only builds on state that already exists.
   *
   * `threadId` is the whole run's thread (`getSnapshotMemoryInfo`), passed on every write.
   * Stores that keep it next to the header filter `listWorkflowRuns` by it without reading entries.
   * @experimental
   */
  async writeWorkflowRunCheckpoint(_args: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    threadId?: string;
    header: WorkflowRunHeader;
    steps: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    stateBase?: StateRef;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedLastTriggerEventId?: string | null;
    requireStoredRun?: boolean;
    expectedRunToken?: string;
  }): Promise<{ lastSeq: number; runToken?: string } | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * Append one entry per given step to a storage v2 run, then one `step-patch` entry per step in
   * `stepPatches` (its ops change the step's latest result, see `latestStepResults`; a step is in
   * `steps` or `stepPatches`, not both), then the full state or a state patch when given (at most
   * one of them). A step's appended entry deletes the step's earlier entries and patches, and the
   * step keeps the place it was first written at (see `latestStepResults`). With `header`, writes
   * it, creating the run if it isn't stored; without, keeps the
   * stored one (see `WorkflowRunAppendHeader`), returns null when the run isn't stored, and then
   * writes a full state when the run's state is due one (`isStateCheckpointDue`). With
   * `startStateSeq` (a resumed run's first append), records it as the run's `startStateSeq`.
   * Returns the run's `lastSeq`.
   *
   * `threadId` is the whole run's thread, as for `writeWorkflowRunCheckpoint`, not only the given steps'.
   *
   * `expectedStatus` is a compare-and-set guard, which every storage v2 store enforces atomically
   * with the write (`supportsGuardedSnapshotWrites` is about v1 snapshots): when the run is stored
   * and its header's status is not one of these values, nothing is written and the call resolves
   * to null. A run that isn't stored yet is always written.
   *
   * `startGuard` and `completionGuard` (on stores whose `supportsWorkflowStepGuards()` is true)
   * check a header-less append of one step against the run as stored, as `updateWorkflowResults`
   * checks a v1 snapshot: `assertWorkflowStepGuard` runs under the run's lock, and a rejection
   * throws its `WorkflowStepConflictError`, with the stored run as `storedSnapshot`, writing nothing.
   * With `completionGuard.pruneOnly`, only the step is written: it keeps its stored metadata and is
   * marked `__continuationStarted`, and the run's state and request context stay as stored. With
   * `startGuard.previousStep`, that step's result is written too when it's still the one the
   * guard's event started, as `updateWorkflowResults` does.
   *
   * `headerPatch` (on stores whose `supportsAppendHeaderPatch()` is true, header-less appends only)
   * patches the stored header in the same write, as `updateWorkflowRunHeader` would right after the
   * append: only when the header's status matches the patch's `expectedStatus`, checked under the
   * same lock as the guards, with `requestContext` merged into the patched header. The entries are
   * appended either way. The result then says whether the patch was applied (`headerApplied`) and
   * holds the header as stored after the write (`header`). A rejection by the guards or the fence
   * (thrown) or by the append's own `expectedStatus` (null) writes neither, and so does a run that
   * isn't stored (null).
   * @experimental
   */
  async appendWorkflowRunEntries(
    _args: {
      workflowName: string;
      runId: string;
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startStateSeq?: number;
      fence?: RunFence;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
    } & WorkflowRunAppendHeader,
  ): Promise<WorkflowRunAppendResult | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * A guarded header-less `appendWorkflowRunEntries` that names the step to mark
   * `__continuationStarted` instead of passing its result, so the result needn't leave the store.
   *
   * With `startGuard`, it is the append with `startGuard.previousStep`: `continued` is the
   * predecessor, written marked when it is still the successful occurrence `continued.eventId`
   * started. With `completionGuard` (`pruneOnly`), it is the prune of `continued.stepId`, guarded
   * by `completionGuard.eventId` alone. The guard
   * and the write are those of `appendWorkflowRunEntries`, with the stored result in place of the
   * given one: the marked entry is the stored result with its stored metadata and the flag.
   *
   * The default loads the stored result and calls `appendWorkflowRunEntries` with it, so the
   * guard still checks the run under the store's lock. Adapters override it to build the marked
   * entry from the stored one inside the append.
   * @experimental
   */
  async appendWorkflowRunEntriesContinuing(args: WorkflowRunContinuingAppend): Promise<WorkflowRunAppendResult | null> {
    const stepId = args.continued.stepId;
    const loaded = await this.loadWorkflowRunSteps({
      workflowName: args.workflowName,
      runId: args.runId,
      stepIds: [stepId],
    });
    // Own keys only: a step id such as `constructor` must not find an inherited member.
    const result = loaded && Object.hasOwn(loaded, stepId) ? loaded[stepId] : undefined;
    if (args.completionGuard) {
      const { continued: _continued, startGuard: _startGuard, completionGuard, ...append } = args;
      // A missing result is passed on as it is: the append checks the fence, then the guard rejects it.
      return this.appendWorkflowRunEntries({ ...append, steps: { [stepId]: result! }, completionGuard });
    }
    const { continued, startGuard, completionGuard: _completionGuard, ...append } = args;
    return this.appendWorkflowRunEntries({
      ...append,
      startGuard: { ...startGuard, ...(result && { previousStep: { ...continued, result } }) },
    });
  }

  /**
   * Merge `result` into a storage v2 run's latest entry for `stepId` (per element for array
   * outputs, as `mergeStepResult` does), and append the merged result, then `statePatch` when
   * given. Keeps the stored header like a header-less `appendWorkflowRunEntries`, and like it then
   * writes a full state when due. Concurrent merges into one step each see the others' elements.
   * Returns the run's `lastSeq` and the merged result, or null when the run isn't stored.
   * @experimental
   */
  async mergeWorkflowRunStepResult(_args: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * A storage v2 run's state as of `seq` (latest without it), rebuilt like `loadWorkflowRun`'s, with
   * only the top-level `keys` when given (`pickStateKeys`). Null when the run isn't stored.
   * @experimental
   */
  async loadWorkflowRunState(_args: {
    workflowName: string;
    runId: string;
    seq?: number;
    keys?: string[];
  }): Promise<Record<string, any> | null> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * Append a draft of a stored storage v2 run's state: `ops` applied to the version `on`, or a full
   * `state`. A draft doesn't change the run's state; nested runs build on it. Returns its `seq`.
   * @experimental
   */
  async appendWorkflowRunStateDraft(
    _args: { workflowName: string; runId: string } & (
      | { on: StateVersion; ops: StatePatchOp[] }
      | { state: Record<string, any> }
    ),
  ): Promise<{ seq: number }> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * Delete the state entries of a storage v2 run that nothing reads any more (see
   * `unusedStateEntries`), for an engine to call once a drive of the run has ended. Does nothing
   * when the run was written after `expectedLastSeq`, or isn't the run `expectedRunToken` names. A
   * failure is logged, not thrown: the rows stay until a later drive's call drops them.
   *
   * `protectDraftSeqs` names the drafts the ended drive handed to nested runs: a child links its
   * draft with its own first write, which can land after the drive ends, so these are kept (with
   * what they build on, as a linked draft is) even when no run references them yet. A later drive's
   * call judges them by their real references.
   * @experimental
   */
  async dropUnusedStateEntries(_args: {
    workflowName: string;
    runId: string;
    expectedLastSeq: number;
    expectedRunToken?: string;
    protectDraftSeqs?: readonly number[];
  }): Promise<void> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * For stores to call once a header-less append or a step merge has committed, with the run's
   * state columns after it. When the run's state is due a full state (`isStateCheckpointDue`),
   * rebuilds it as of `stateSeq`, outside the write's lock, and has `writeStateCheckpoint` append
   * it unless another state write got in first. A failure is logged, not thrown: the write before
   * it has committed, and the run's next header-less append or merge tries again.
   */
  protected async checkpointStateIfDue({
    workflowName,
    runId,
    columns,
  }: {
    workflowName: string;
    runId: string;
    columns: StoredStateColumns;
  }): Promise<void> {
    if (!isStateCheckpointDue(columns)) return;
    try {
      const state = await this.loadWorkflowRunState({ workflowName, runId, seq: columns.stateSeq });
      if (state) await this.writeStateCheckpoint({ workflowName, runId, stateSeq: columns.stateSeq, state });
    } catch (error) {
      this.logger.warn('Failed to write a storage v2 state checkpoint', { workflowName, runId, error });
    }
  }

  /**
   * Append `state`, the run's state as of `stateSeq`, as a full state entry, and start the run's
   * state columns over from it, only while the run's `stateSeq` is still `stateSeq`. Leaves the
   * header and `updatedAt` alone.
   */
  protected async writeStateCheckpoint(_args: {
    workflowName: string;
    runId: string;
    stateSeq: number;
    state: Record<string, any>;
  }): Promise<void> {
    throw runJournalNotSupportedError(this.constructor.name);
  }

  /**
   * In-memory, LibSQL, and PostgreSQL storage return an empty object without writing when the workflow run does not
   * exist. Remaining adapters are being aligned under COR-1448; callers must not rely on this method to create the
   * initial run snapshot. Not supported for storage v2 runs.
   */
  abstract updateWorkflowResults({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    state,
    fence,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext: Record<string, any>;
    /**
     * Workflow state to record as `context.__state` in the same atomic update as
     * the step result, so a crash can't persist one without the other.
     */
    state?: Record<string, any>;
    fence?: RunFence;
    startGuard?: WorkflowStepStartGuard;
    completionGuard?: WorkflowStepCompletionGuard;
  }): Promise<Record<string, StepResult<any, any, any, any>>>;

  /**
   * `storageVersion` picks the store to patch. Without it, adapters that support run journals
   * patch the run wherever it is stored.
   */
  abstract updateWorkflowState({
    workflowName,
    runId,
    opts,
    fence,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
    /** @experimental */
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined>;

  /**
   * Whether `persistWorkflowSnapshot` enforces its `expectedStatus` guard atomically
   * with the write. Adapters that return false ignore the guard, so callers that
   * need it must check the run status themselves before writing.
   */
  supportsGuardedSnapshotWrites(): boolean {
    return false;
  }

  /**
   * Upserts a run snapshot.
   *
   * `expectedStatus` is an optional compare-and-set guard, honored only by adapters
   * where `supportsGuardedSnapshotWrites()` is true. When the run already has a
   * snapshot whose status is not one of these values, the write is skipped and the
   * call resolves to `false`. A run with no snapshot yet is always written. Adapters
   * that honor the guard resolve to `true` after a write; others resolve to `undefined`.
   *
   * `expectedLastTriggerEventId` is a compare-and-set guard on the last resume or time travel event
   * applied to the run: the last entry of its `appliedTriggerEventIds`, `null` when none was
   * applied. When the run is stored and that entry is not this value, nothing is written and the
   * call resolves to `false` (null for `writeWorkflowRunCheckpoint`). Honored atomically with the
   * write by stores whose `supportsWorkflowStepGuards()` is true; others ignore it. The evented
   * engine sets it so a stalled copy of a resume or time travel event cannot write the run back as
   * it read it after another copy applied the event.
   *
   * With `expectedLastTriggerEventId`, `requireStoredRun` also rejects the write when the run isn't
   * stored, instead of creating it: a run that was read and then deleted (a finished run whose
   * snapshot its workflow declined) must not come back from a stale write.
   */
  abstract persistWorkflowSnapshot(_: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedLastTriggerEventId?: string | null;
    requireStoredRun?: boolean;
  }): Promise<boolean | void>;

  /**
   * `storageVersion` limits the lookup to one store. Without it, adapters that support run
   * journals look in both.
   */
  abstract loadWorkflowSnapshot({
    workflowName,
    runId,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    /** @experimental */
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | null>;

  /**
   * Returns only the persisted status of a run, or `null` when the run has no
   * snapshot. Adapters that support run journals look in both stores, as
   * `loadWorkflowSnapshot` does without `storageVersion`. Adapters should override
   * this to avoid reading the whole snapshot (a storage v2 run's header has the
   * status); the default loads it. `storageVersion` limits the lookup to one store.
   */
  async loadWorkflowRunStatus({
    workflowName,
    runId,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    /** @experimental Limits the lookup to one store, as on `loadWorkflowSnapshot`. */
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunStatus | null> {
    const snapshot = await this.loadWorkflowSnapshot({ workflowName, runId, storageVersion });
    return snapshot?.status ?? null;
  }

  /** Adapters that support run journals list runs of both versions. */
  abstract listWorkflowRuns(args?: StorageListWorkflowRunsInput): Promise<WorkflowRuns>;

  /**
   * `storageVersion` limits the lookup to one store. Without it, adapters that support run
   * journals look in both.
   */
  abstract getWorkflowRunById(args: {
    runId: string;
    workflowName?: string;
    /** @experimental */
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null>;

  /**
   * Whether `deleteWorkflowRunById` enforces its `expectedStatus` and `expectedGuardedOnlySnapshotId`
   * guards atomically with the delete. Adapters that return false ignore them, so callers that need
   * them must keep the run instead.
   */
  supportsGuardedRunDeletes(): boolean {
    return false;
  }

  /**
   * `expectedStatus` and `expectedGuardedOnlySnapshotId` are optional compare-and-delete guards,
   * honored only by adapters where `supportsGuardedRunDeletes()` is true: when the run is stored (in
   * `storageVersion`'s store, or in either without it) with a status that is not one of these
   * values, or without that `guardedOnlySnapshotId`, nothing is deleted.
   */
  abstract deleteWorkflowRunById(args: {
    runId: string;
    workflowName: string;
    storageVersion?: 1 | 2;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedGuardedOnlySnapshotId?: string;
  }): Promise<void>;
}
