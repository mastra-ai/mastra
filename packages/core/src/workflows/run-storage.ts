import type { WorkflowsStorage } from '../storage/domains/workflows/base';
import type { StateRef, StepResultSummary, WorkflowRunHeader } from '../storage/domains/workflows/journal';
import { pickStateKeys } from '../storage/domains/workflows/journal';
import { getSnapshotMemoryInfo } from '../storage/domains/workflows/snapshot-memory-info';
import type { StatePatchOp } from '../storage/domains/workflows/state-patch';
import type { RunFence } from '../storage/run-fencing';
import type { UpdateWorkflowStateOptions } from '../storage/types';
import type { WorkflowStepCompletionGuard, WorkflowStepStartGuard } from '../storage/workflow-step-guard';
import { stubStepResult } from './run-journal';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from './types';
import { waitForSuspendedSnapshot } from './utils';

/**
 * Every store call a run makes, for the run's storage version. Call sites make the same call for
 * both versions, so a storage v2 run never reaches a v1 store method.
 *
 * @internal
 */
export interface RunStorage {
  loadHeader(): Promise<WorkflowRunHeader | null>;
  /** Only the run's stored status, without reading its snapshot where the store allows. */
  loadStatus(): Promise<WorkflowRunStatus | null>;
  /** The run's header as stored after the update, or null when the compare-and-set didn't apply. */
  updateHeader(opts: UpdateWorkflowStateOptions): Promise<WorkflowRunHeader | null>;
  /** What resume needs. v2 returns successful steps as stubs. `wait` polls while running/pending. */
  loadForResume(opts: { wait: boolean }): Promise<WorkflowRunState | null>;
  /** Fully materialized, for restart and time travel. */
  loadFull(): Promise<WorkflowRunState | null>;
  /**
   * Replaces the stored run: the pending/waiting snapshot written before the engine runs, or a
   * pruned one. With `stateBase` (a storage v2 nested run starting from a stored version of its
   * parent's state), the state is stored as that version instead of a copy. `fence` makes the store
   * reject the write when this execution no longer owns the run. With `expectedLastTriggerEventId`,
   * nothing is written to a stored run whose last applied trigger event is another one (see
   * `persistWorkflowSnapshot`). `storedRun`, a header `loadHeader` returned, also refuses the write
   * when that run is no longer stored: it was deleted, or on v2, deleted and its id reused. Resolves
   * to false when a guard rejected the write.
   */
  writeSnapshot(
    snapshot: WorkflowRunState,
    resourceId?: string,
    opts?: {
      stateBase?: StateRef;
      fence?: RunFence;
      expectedLastTriggerEventId?: string | null;
      storedRun?: WorkflowRunHeader;
    },
  ): Promise<boolean>;
  /** After a claim: has nothing been written to the run since `claimed` was loaded? */
  isClaimUnused(claimed: WorkflowRunState, resumedStepId: string): Promise<boolean>;
  /**
   * What the store reported for the state of a snapshot loaded by `loadForResume` or `loadFull`:
   * the run's `lastSeq` it is as of, its `statePatchBytes` and its `statePatchCount`.
   */
  storedState(
    snapshot: WorkflowRunState,
  ): { seq: number; patchBytes: number; patchCount: number; runToken?: string } | undefined;
  /**
   * The state the run's current drive started from: as of its latest checkpoint, or as of the
   * resume that started the drive. Undefined for v1, or when the run or that version isn't stored.
   */
  loadDriveStartState(): Promise<Record<string, any> | undefined>;

  // The evented engine's operations.

  loadResourceId(): Promise<string | undefined>;
  /** The header and `stepId`'s result. v1 loads every step. */
  loadStep(stepId: string): Promise<StepSnapshot | null>;
  /**
   * The latest results of `stepIds` (steps without one left out), among the run's writes up to
   * `upToSeq` (a `seq` a write returned) on v2. v1 loads every step and ignores `upToSeq`.
   */
  loadSteps(stepIds: string[], opts?: { upToSeq?: number }): Promise<StepResults>;
  /** The run's latest stored state, with only the top-level `keys` when given. `{}` when the run isn't stored. */
  loadState(keys?: string[]): Promise<Record<string, any>>;
  /** `state` (v1) or `statePatch` (v2) is written in the same write. */
  writeStepResult(write: StepResultWrite): Promise<StepWriteResult | undefined>;
  /** A foreach step's write: the store merges `result.output` into the stored array by index. */
  mergeStepResult(write: MergeStepResultWrite): Promise<StepWriteResult | undefined>;
  writeState(write: StateWrite & { requestContext: Record<string, any> }): Promise<void>;
  /**
   * With a guard, deletes the run only while its stored status is `expectedStatus` and its record
   * carries `expectedGuardedOnlySnapshotId`, checked atomically with the delete; a store that can't
   * guarantee that keeps the run.
   */
  delete(opts?: RunDeleteGuard): Promise<void>;
}

type RunDeleteGuard = { expectedStatus: WorkflowRunStatus; expectedGuardedOnlySnapshotId: string };

type StepResults = Record<string, StepResult<any, any, any, any>>;

type StepSnapshot = WorkflowRunHeader & { context: WorkflowRunState['context'] };

/** v1 writes the full state, v2 a patch on the stored state, so concurrent writers keep each other's keys. */
type StateWrite = { state?: Record<string, any>; statePatch?: StatePatchOp[] };

type StepResultWrite = StateWrite & {
  stepId: string;
  /**
   * Left out only by a prune (`completionGuard.pruneOnly`) on v2: the store then marks its own
   * stored result of `stepId` (`appendWorkflowRunEntriesContinuing`).
   */
  result?: StepResult<any, any, any, any>;
  requestContext: Record<string, any>;
  /** The store rejects the write unless this delivery may start the step (not on v2's `mergeStepResult`). */
  startGuard?: WorkflowStepStartGuard;
  /** The store rejects the write unless this delivery owns the running step (not on v2's `mergeStepResult`). */
  completionGuard?: WorkflowStepCompletionGuard;
  /**
   * An `updateHeader` to make once the step is written (not on `mergeStepResult`). v2 makes it in
   * the same store write where the store supports it; v1, and v2 on other stores, make the two
   * calls. A write the store rejects by throwing (a guard, the fence) makes neither. When the step
   * write finds no stored run, the one-write path writes nothing, and the two-call paths still make
   * the `updateHeader`, which finds no run either.
   */
  headerPatch?: UpdateWorkflowStateOptions;
  /**
   * v2 only, with `startGuard` (then without `previousStep`): the predecessor of `stepId`, which
   * the store marks `__continuationStarted` from its own stored result
   * (`appendWorkflowRunEntriesContinuing`).
   */
  continued?: { stepId: string; eventId: string };
};

/** A merged write always carries its result. */
type MergeStepResultWrite = StepResultWrite & { result: StepResult<any, any, any, any>; continued?: undefined };

/**
 * After a step write: v1 returns every step's result, v2 the written step's (merged, for
 * `mergeStepResult`) and the run's `lastSeq`. `results` is `{}` when the run isn't stored, and after
 * a prune with `continued`; the whole result is undefined without a store. With `headerPatch`,
 * `header` says whether the patch was applied and holds the run's header as stored after it (null
 * when the run isn't stored).
 */
type StepWriteResult = { results: StepResults; seq?: number; header?: HeaderPatchResult };

/** @internal */
export type HeaderPatchResult = { applied: boolean; stored: WorkflowRunHeader | null };

type RunStorageArgs = {
  workflowName: string;
  runId: string;
  /** Resolved per call, so a run built before Mastra has storage still finds it later. */
  getStore(): Promise<WorkflowsStorage | undefined>;
};

/** @internal */
export function createRunStorage({ storageVersion, ...args }: RunStorageArgs & { storageVersion: 1 | 2 }): RunStorage {
  return storageVersion === 2 ? new RunStorageV2(args) : new RunStorageV1(args);
}

class RunStorageV1 implements RunStorage {
  readonly #workflowName: string;
  readonly #runId: string;
  readonly #getStore: () => Promise<WorkflowsStorage | undefined>;

  constructor({ workflowName, runId, getStore }: RunStorageArgs) {
    this.#workflowName = workflowName;
    this.#runId = runId;
    this.#getStore = getStore;
  }

  async #load(store: WorkflowsStorage | undefined): Promise<WorkflowRunState | null> {
    return (
      (await store?.loadWorkflowSnapshot({
        workflowName: this.#workflowName,
        runId: this.#runId,
        storageVersion: 1,
      })) ?? null
    );
  }

  async loadHeader(): Promise<WorkflowRunHeader | null> {
    return this.#load(await this.#getStore());
  }

  async loadStatus(): Promise<WorkflowRunStatus | null> {
    const store = await this.#getStore();
    // Older adapters ignore storageVersion and could return a v2 run's status for the same id.
    const versioned = store as { supportsVersionedRunStatus?: () => boolean } | undefined;
    if (store && versioned?.supportsVersionedRunStatus?.() !== true) {
      return (await this.#load(store))?.status ?? null;
    }
    return (
      (await store?.loadWorkflowRunStatus({
        workflowName: this.#workflowName,
        runId: this.#runId,
        storageVersion: 1,
      })) ?? null
    );
  }

  async updateHeader(opts: UpdateWorkflowStateOptions): Promise<WorkflowRunHeader | null> {
    const store = await this.#getStore();
    const updated = await store?.updateWorkflowState({
      workflowName: this.#workflowName,
      runId: this.#runId,
      storageVersion: 1,
      opts,
    });
    return updated ?? null;
  }

  async loadForResume({ wait }: { wait: boolean }): Promise<WorkflowRunState | null> {
    const store = await this.#getStore();
    if (!wait) return this.#load(store);
    return waitForSuspendedSnapshot(
      store && { loadWorkflowSnapshot: () => this.#load(store) },
      this.#workflowName,
      this.#runId,
    );
  }

  async loadFull(): Promise<WorkflowRunState | null> {
    return this.#load(await this.#getStore());
  }

  async writeSnapshot(
    snapshot: WorkflowRunState,
    resourceId?: string,
    {
      fence,
      expectedLastTriggerEventId,
      storedRun,
    }: { fence?: RunFence; expectedLastTriggerEventId?: string | null; storedRun?: WorkflowRunHeader } = {},
  ): Promise<boolean> {
    const store = await this.#getStore();
    const written = await store?.persistWorkflowSnapshot({
      workflowName: this.#workflowName,
      runId: this.#runId,
      resourceId,
      snapshot,
      fence,
      ...(expectedLastTriggerEventId !== undefined && { expectedLastTriggerEventId }),
      ...(storedRun && { requireStoredRun: true }),
    });
    return written !== false;
  }

  async isClaimUnused(claimed: WorkflowRunState, resumedStepId: string): Promise<boolean> {
    const current = await this.#load(await this.#getStore());

    const claimedPaths = Object.keys(claimed.suspendedPaths ?? {});
    const currentPaths = Object.keys(current?.suspendedPaths ?? {});
    const claimedStepIds = Object.keys(claimed.context ?? {});
    const currentStepIds = Object.keys(current?.context ?? {});
    const resumedStepResult = current?.context?.[resumedStepId] as { status?: string } | undefined;

    // Every one of these must still look exactly as it did at claim time. The status alone
    // is not enough evidence: the engine deliberately suppresses `running` step persists
    // while the last persisted status is `suspended`, so a run that failed midway can still
    // read back as `running`.
    return (
      current?.status === 'running' &&
      currentPaths.length === claimedPaths.length &&
      claimedPaths.every(path => currentPaths.includes(path)) &&
      currentStepIds.length === claimedStepIds.length &&
      claimedStepIds.every(stepId => currentStepIds.includes(stepId)) &&
      resumedStepResult?.status === 'suspended'
    );
  }

  storedState(): undefined {
    return undefined;
  }

  async loadResourceId(): Promise<string | undefined> {
    const store = await this.#getStore();
    const run = await store?.getWorkflowRunById({
      workflowName: this.#workflowName,
      runId: this.#runId,
      storageVersion: 1,
    });
    return run?.resourceId;
  }

  async loadStep(): Promise<StepSnapshot | null> {
    return this.#load(await this.#getStore());
  }

  async loadSteps(stepIds: string[]): Promise<StepResults> {
    const context = (await this.#load(await this.#getStore()))?.context ?? {};
    return Object.fromEntries(stepIds.filter(id => context[id]).map(id => [id, context[id] as StepResults[string]]));
  }

  async loadState(keys?: string[]): Promise<Record<string, any>> {
    const snapshot = await this.#load(await this.#getStore());
    // The evented engine keeps a v1 run's latest state in its `__state` pseudo-step.
    return pickStateKeys((snapshot?.context?.__state as Record<string, any>) ?? snapshot?.value ?? {}, keys);
  }

  async writeStepResult({
    stepId,
    result,
    requestContext,
    state,
    statePatch,
    startGuard,
    completionGuard,
    headerPatch,
    continued,
  }: StepResultWrite): Promise<StepWriteResult | undefined> {
    if (statePatch) throw new Error('Storage v1 runs write the whole state, not a patch');
    if (continued || result === undefined) throw new Error('Storage v1 runs take a step result, not `continued`');
    const store = await this.#getStore();
    const results = await store?.updateWorkflowResults({
      workflowName: this.#workflowName,
      runId: this.#runId,
      stepId,
      result,
      requestContext,
      ...(state !== undefined ? { state } : {}),
      ...(startGuard ? { startGuard } : {}),
      ...(completionGuard ? { completionGuard } : {}),
    });
    if (!headerPatch || !results) return results && { results };
    return { results, header: await patchHeaderAfterWrite(this, headerPatch) };
  }

  mergeStepResult(write: MergeStepResultWrite): Promise<StepWriteResult | undefined> {
    if (write.headerPatch) throw new Error('A merged step result does not patch the header');
    // v1 stores already merge a foreach result's array by index.
    return this.writeStepResult(write);
  }

  async writeState({ state, statePatch, requestContext }: StateWrite & { requestContext: Record<string, any> }) {
    if (statePatch) throw new Error('Storage v1 runs write the whole state, not a patch');
    // Passing `state` makes the store replace `__state` whole instead of merging it like a step result.
    await this.writeStepResult({
      stepId: '__state',
      result: state as StepResult<any, any, any, any>,
      requestContext,
      state,
    });
  }

  async delete(opts?: RunDeleteGuard): Promise<void> {
    const store = await this.#getStore();
    if (!opts) {
      await store?.deleteWorkflowRunById({ workflowName: this.#workflowName, runId: this.#runId });
    } else if (store?.supportsGuardedRunDeletes()) {
      await store.deleteWorkflowRunById({
        workflowName: this.#workflowName,
        runId: this.#runId,
        storageVersion: 1,
        ...opts,
      });
    }
  }

  async loadDriveStartState(): Promise<undefined> {
    return undefined;
  }
}

// Keyed by the loaded snapshot, not the RunStorage: the parent-claim path loads a parent's
// snapshot through a throwaway RunStorage, and the parent Run's own RunStorage releases it.
const claimedSeqs = new WeakMap<WorkflowRunState, number>();
const storedStates = new WeakMap<
  WorkflowRunState,
  { seq: number; patchBytes: number; patchCount: number; runToken?: string }
>();

// The stored run a loaded header came from, so a write can name that run (`storedRun`).
const headerRunTokens = new WeakMap<WorkflowRunHeader, string>();

class RunStorageV2 implements RunStorage {
  readonly #workflowName: string;
  readonly #runId: string;
  readonly #getStore: () => Promise<WorkflowsStorage | undefined>;

  constructor({ workflowName, runId, getStore }: RunStorageArgs) {
    this.#workflowName = workflowName;
    this.#runId = runId;
    this.#getStore = getStore;
  }

  async #loadSummary(store: WorkflowsStorage): Promise<WorkflowRunState | null> {
    const run = await store.loadWorkflowRun({
      workflowName: this.#workflowName,
      runId: this.#runId,
      successfulSteps: 'summary',
    });
    if (!run) return null;
    const context: Record<string, unknown> = { ...run.steps };
    for (const stepId of run.summarizedStepIds) {
      context[stepId] = stubStepResult(run.steps[stepId] as StepResultSummary);
    }
    const snapshot = { ...run.header, context, value: run.state } as WorkflowRunState;
    claimedSeqs.set(snapshot, run.lastSeq);
    storedStates.set(snapshot, {
      seq: run.lastSeq,
      patchBytes: run.statePatchBytes,
      patchCount: run.statePatchCount,
      runToken: run.runToken,
    });
    return snapshot;
  }

  async loadHeader(): Promise<WorkflowRunHeader | null> {
    const store = await this.#getStore();
    const stored = await store?.loadWorkflowRunHeader({ workflowName: this.#workflowName, runId: this.#runId });
    if (stored?.runToken !== undefined) headerRunTokens.set(stored.header, stored.runToken);
    return stored?.header ?? null;
  }

  async loadStatus(): Promise<WorkflowRunStatus | null> {
    return (await this.loadHeader())?.status ?? null;
  }

  async updateHeader(opts: UpdateWorkflowStateOptions): Promise<WorkflowRunHeader | null> {
    const store = await this.#getStore();
    const updated = await store?.updateWorkflowRunHeader({
      workflowName: this.#workflowName,
      runId: this.#runId,
      opts,
    });
    return updated?.header ?? null;
  }

  async loadForResume({ wait }: { wait: boolean }): Promise<WorkflowRunState | null> {
    const store = await this.#getStore();
    if (!store) return null;
    if (!wait) return this.#loadSummary(store);
    return waitForSuspendedSnapshot(
      { loadWorkflowSnapshot: () => this.#loadSummary(store) },
      this.#workflowName,
      this.#runId,
    );
  }

  async loadFull(): Promise<WorkflowRunState | null> {
    const store = await this.#getStore();
    const run = await store?.loadWorkflowRun({
      workflowName: this.#workflowName,
      runId: this.#runId,
      successfulSteps: 'full',
    });
    if (!run) return null;
    const snapshot = { ...run.header, context: run.steps, value: run.state } as WorkflowRunState;
    storedStates.set(snapshot, {
      seq: run.lastSeq,
      patchBytes: run.statePatchBytes,
      patchCount: run.statePatchCount,
      runToken: run.runToken,
    });
    return snapshot;
  }

  async writeSnapshot(
    snapshot: WorkflowRunState,
    resourceId?: string,
    {
      stateBase,
      fence,
      expectedLastTriggerEventId,
      storedRun,
    }: {
      stateBase?: StateRef;
      fence?: RunFence;
      expectedLastTriggerEventId?: string | null;
      storedRun?: WorkflowRunHeader;
    } = {},
  ): Promise<boolean> {
    const store = await this.#getStore();
    // The evented engine keeps its state in `context.__state`; on v2 that's the run's state, not a step.
    const { context, value, ...header } = snapshot;
    const { __state: _state, ...steps } = context as Record<string, any>;
    if (!store) return true;
    const written = await store.writeWorkflowRunCheckpoint({
      workflowName: this.#workflowName,
      runId: this.#runId,
      resourceId,
      threadId: getSnapshotMemoryInfo(snapshot)?.threadId,
      header,
      steps: steps as WorkflowRunState['context'],
      fence,
      ...(expectedLastTriggerEventId !== undefined && { expectedLastTriggerEventId }),
      ...(storedRun && { requireStoredRun: true, expectedRunToken: headerRunTokens.get(storedRun) }),
      ...(stateBase ? { stateBase } : { state: value }),
    });
    return written !== null;
  }

  storedState(
    snapshot: WorkflowRunState,
  ): { seq: number; patchBytes: number; patchCount: number; runToken?: string } | undefined {
    return storedStates.get(snapshot);
  }

  async loadDriveStartState(): Promise<Record<string, any> | undefined> {
    const store = await this.#getStore();
    const args = { workflowName: this.#workflowName, runId: this.#runId };
    const seq = (await store?.loadWorkflowRunHeader(args))?.startStateSeq;
    if (seq === undefined) return undefined;
    return (await store!.loadWorkflowRunState({ ...args, seq })) ?? undefined;
  }

  async isClaimUnused(claimed: WorkflowRunState, resumedStepId: string): Promise<boolean> {
    // Without the seq it was claimed at, the run may have written since. A run stuck `running`
    // is safer than re-arming a suspension whose downstream steps may have fired.
    const claimedSeq = claimedSeqs.get(claimed);
    if (claimedSeq === undefined) return false;
    // With no write since the claim, the resumed step's stored result is the claimed one.
    if ((claimed.context?.[resumedStepId] as { status?: string } | undefined)?.status !== 'suspended') return false;

    const store = await this.#getStore();
    const current = await store?.loadWorkflowRunHeader({ workflowName: this.#workflowName, runId: this.#runId });
    if (!current) return false;

    // Every step write appends an entry, so an unchanged `lastSeq` proves no step was written.
    // The engine's first write also clears `suspendedPaths`, even when it appends no step.
    const claimedPaths = Object.keys(claimed.suspendedPaths ?? {});
    const currentPaths = Object.keys(current.header.suspendedPaths ?? {});
    return (
      current.header.status === 'running' &&
      current.lastSeq === claimedSeq &&
      currentPaths.length === claimedPaths.length &&
      claimedPaths.every(path => currentPaths.includes(path))
    );
  }

  async loadResourceId(): Promise<string | undefined> {
    const store = await this.#getStore();
    return (await store?.loadWorkflowRunHeader({ workflowName: this.#workflowName, runId: this.#runId }))?.resourceId;
  }

  async loadStep(stepId: string): Promise<StepSnapshot | null> {
    const store = await this.#getStore();
    // One store read, so the header and the step are the same version of the run even while other
    // writers keep appending to it.
    const stored = await store?.loadWorkflowRunStep({ workflowName: this.#workflowName, runId: this.#runId, stepId });
    return stored ? ({ ...stored.header, context: stored.steps } as StepSnapshot) : null;
  }

  async loadSteps(stepIds: string[], { upToSeq }: { upToSeq?: number } = {}): Promise<StepResults> {
    const store = await this.#getStore();
    return (
      (await store?.loadWorkflowRunSteps({ workflowName: this.#workflowName, runId: this.#runId, stepIds, upToSeq })) ??
      {}
    );
  }

  async loadState(keys?: string[]): Promise<Record<string, any>> {
    const store = await this.#getStore();
    return (await store?.loadWorkflowRunState({ workflowName: this.#workflowName, runId: this.#runId, keys })) ?? {};
  }

  async writeStepResult({
    stepId,
    result,
    requestContext,
    state,
    statePatch,
    startGuard,
    completionGuard,
    headerPatch,
    continued,
  }: StepResultWrite): Promise<StepWriteResult | undefined> {
    if (state) throw wholeStateOnV2();
    const store = await this.#getStore();
    if (!store) return undefined;
    // One write with one fence check, rather than the append and then the header's own write.
    const patchInAppend = !!headerPatch && store.supportsAppendHeaderPatch();
    const append = {
      workflowName: this.#workflowName,
      runId: this.#runId,
      requestContext,
      ...(statePatch?.length ? { statePatch } : {}),
      ...(patchInAppend ? { headerPatch } : {}),
    };
    let written: Awaited<ReturnType<WorkflowsStorage['appendWorkflowRunEntries']>>;
    if (result === undefined) {
      if (!completionGuard?.pruneOnly || startGuard || continued) {
        throw new Error('Only a prune leaves out the step result');
      }
      written = await store.appendWorkflowRunEntriesContinuing({
        ...append,
        steps: {},
        continued: { stepId },
        completionGuard: { ...completionGuard, pruneOnly: true },
      });
    } else if (continued) {
      if (!startGuard || startGuard.previousStep || completionGuard) {
        throw new Error(
          'A step write names its predecessor with `continued` only under a start guard without `previousStep`',
        );
      }
      written = await store.appendWorkflowRunEntriesContinuing({
        ...append,
        steps: { [stepId]: result },
        continued,
        startGuard,
      });
    } else {
      written = await store.appendWorkflowRunEntries({
        ...append,
        steps: { [stepId]: result },
        startGuard,
        completionGuard,
      });
    }
    const results = written
      ? { results: result === undefined ? {} : { [stepId]: result }, seq: written.lastSeq }
      : { results: {} };
    if (!headerPatch) return results;
    if (!patchInAppend) return { ...results, header: await patchHeaderAfterWrite(this, headerPatch) };
    // A store that applied the patch but left out the header it stored is read again, so a refused
    // claim on an ended run is still seen.
    const stored = written ? (written.header ?? (await this.loadHeader())) : null;
    return { ...results, header: { applied: !!written?.headerApplied, stored } };
  }

  async mergeStepResult({
    stepId,
    result,
    requestContext,
    state,
    statePatch,
    startGuard,
    completionGuard,
    headerPatch,
  }: MergeStepResultWrite): Promise<StepWriteResult | undefined> {
    if (state) throw wholeStateOnV2();
    if (startGuard || completionGuard) throw new Error('Storage v2 runs do not support step guards');
    if (headerPatch) throw new Error('A merged step result does not patch the header');
    const store = await this.#getStore();
    if (!store) return undefined;
    const merged = await store.mergeWorkflowRunStepResult({
      workflowName: this.#workflowName,
      runId: this.#runId,
      stepId,
      result,
      requestContext,
      ...(statePatch?.length ? { statePatch } : {}),
    });
    return merged ? { results: { [stepId]: merged.result }, seq: merged.lastSeq } : { results: {} };
  }

  async writeState({ state, statePatch, requestContext }: StateWrite & { requestContext: Record<string, any> }) {
    if (state) throw wholeStateOnV2();
    if (!statePatch?.length) return;
    const store = await this.#getStore();
    await store?.appendWorkflowRunEntries({
      workflowName: this.#workflowName,
      runId: this.#runId,
      steps: {},
      requestContext,
      statePatch,
    });
  }

  async delete(opts?: RunDeleteGuard): Promise<void> {
    const store = await this.#getStore();
    if (!opts) {
      await store?.deleteWorkflowRunById({ workflowName: this.#workflowName, runId: this.#runId });
    } else if (store?.supportsGuardedRunDeletes()) {
      await store.deleteWorkflowRunById({
        workflowName: this.#workflowName,
        runId: this.#runId,
        storageVersion: 2,
        ...opts,
      });
    }
  }
}

/** A step write's `headerPatch` as its own write, for stores that can't apply it in the step write. */
async function patchHeaderAfterWrite(
  runStorage: RunStorage,
  headerPatch: UpdateWorkflowStateOptions,
): Promise<HeaderPatchResult> {
  const updated = await runStorage.updateHeader(headerPatch);
  if (updated) return { applied: true, stored: updated };
  return { applied: false, stored: await runStorage.loadHeader() };
}

function wholeStateOnV2(): Error {
  // A whole state would drop the keys a concurrent step (a parallel arm, a foreach iteration) wrote.
  return new Error('Storage v2 runs write state as a patch, not the whole state');
}
