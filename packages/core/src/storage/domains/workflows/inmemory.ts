import { randomUUID } from 'node:crypto';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '../../../workflows';
import { normalizePerPage } from '../../base';
import { matchesRunFence, resolveRunFence, RunFenceConflictError } from '../../run-fencing';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
} from '../../run-fencing';
import type {
  StorageWorkflowRun,
  WorkflowRun,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
} from '../../types';
import { matchesExpectedWorkflowStatus } from '../../types';
import { createEmptyWorkflowSnapshot, mergeStepResult, mergeWorkflowStepResult } from '../../workflow-snapshot';
import type { InMemoryDB } from '../inmemory-db';
import { WorkflowsStorage } from './base';
import {
  applyStateColumnsWrite,
  latestStepResults,
  materializeState,
  materializeWorkflowRun,
  pickStateKeys,
  stateBaseOf,
  stateColumnsWrite,
  summarizeStepResult,
  unusedStateEntries,
} from './journal';
import type {
  StateRef,
  StateVersion,
  StoredStateColumns,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  WorkflowRunAppendHeader,
  WorkflowRunAppendResult,
  WorkflowRunEntry,
  WorkflowRunHeader,
} from './journal';
import { getSnapshotMemoryInfo } from './snapshot-memory-info';
import type { StatePatchOp } from './state-patch';

/**
 * Deep-clone in-memory workflow state.
 *
 * We previously used `JSON.parse(JSON.stringify(x))` here, but the agent loop
 * and workflow engine legitimately place values in step results that don't
 * survive JSON round-tripping:
 * - `Date` instances (e.g. `response.timestamp`) — JSON turns them into ISO
 *   strings, downstream consumers that do `.getTime()` then break.
 * - Explicitly-`undefined` properties (e.g. `headers`, `providerMetadata`,
 *   `usage.{cacheRead, cacheWrite, reasoning}`) — JSON drops keys with
 *   `undefined` values, breaking snapshot assertions that include them.
 * - `Error` instances (e.g. tool execution failures, AssertionErrors from
 *   inside `tool.execute`) — JSON strips `message`/`name`/`stack` (non-
 *   enumerable). `structuredClone` isn't enough either — it preserves the
 *   Error type but drops subclass-specific enumerable props (`actual`,
 *   `expected`, `operator`).
 *
 * The custom walk below preserves all of that. It also handles builtins with
 * internal slots explicitly — `Map`, `Set`, `RegExp`, `URL`, `ArrayBuffer`,
 * typed arrays, and `DataView` — because cloning them via `Object.create(proto)`
 * would produce a value that passes `instanceof` but whose methods throw (the
 * internal slots were never initialized). Null-prototype dictionaries keep
 * their null prototype.
 */
/** @internal Exported for testing only. */
export function cloneRunData<T>(value: T): T {
  return deepCloneForRun(value, new WeakMap()) as T;
}

/**
 * A storage v2 run's state (or state patch) as stored: its JSON form, as the SQL stores keep it, so
 * every store loads the same state (the evented engine diffs against it as JSON).
 */
function storedJson<T>(state: T): T {
  return JSON.parse(JSON.stringify(state));
}

/**
 * A storage v2 run's header as stored. Its request context is kept as JSON, like the SQL stores
 * keep it: request contexts can hold live objects (a chat thread referencing this store, say), which
 * every later write and read would otherwise copy.
 */
function storedRunHeader({ requestContext, ...header }: WorkflowRunHeader): WorkflowRunHeader {
  return { ...cloneRunData(header), ...(requestContext && { requestContext: storedJson(requestContext) }) };
}

function deepCloneForRun(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  const cached = seen.get(value as object);
  if (cached !== undefined) return cached;

  if (value instanceof Date) {
    return new Date(value.getTime());
  }

  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }

  if (value instanceof URL) {
    return new URL(value.href);
  }

  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value) {
      out.set(deepCloneForRun(k, seen), deepCloneForRun(v, seen));
    }
    return out;
  }

  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value) {
      out.add(deepCloneForRun(v, seen));
    }
    return out;
  }

  if (value instanceof ArrayBuffer) {
    return value.slice(0);
  }

  // Typed arrays and DataView — `Object.create(proto)` would yield a shell with
  // no backing buffer, so rebuild against a fresh copy of the underlying bytes.
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) {
      return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    const typed = value as unknown as Uint8Array;
    return new (typed.constructor as Uint8ArrayConstructor)(typed);
  }

  if (value instanceof Error) {
    // Clone via Object.create(proto) so `instanceof Error` and subclass
    // branches keep working (e.g. `expect.any(Error)`) without invoking
    // subclass constructors that may have non-standard signatures
    // (AssertionError expects an options object). Surface `message` as an
    // enumerable own prop so Vitest's snapshot serializer renders it
    // alongside subclass-specific fields.
    const out = Object.create(Object.getPrototypeOf(value)) as Error;
    Object.defineProperty(out, 'message', {
      value: value.message,
      writable: true,
      configurable: true,
      enumerable: true,
    });
    Object.defineProperty(out, 'name', { value: value.name, writable: true, configurable: true });
    // For `stack`, defer to the Error's own `toJSON` if present — that's how
    // producers signal whether they want stack persisted (e.g. step-executor
    // wraps via `getErrorFromUnknown(err, { serializeStack: false })` so the
    // attached toJSON omits stack from the JSON form). We only honour
    // toJSON's stack signal here, not its other fields, to avoid pulling in
    // subclass extras like Chai AssertionError.toJSON's name/ok/stack that
    // the agent-loop snapshot tests don't expect.
    const errRecord = value as unknown as Record<string, unknown>;
    let includeStack = value.stack !== undefined;
    if (includeStack && typeof errRecord.toJSON === 'function') {
      try {
        const serialized = (errRecord.toJSON as () => unknown)();
        if (serialized && typeof serialized === 'object' && !('stack' in serialized)) {
          includeStack = false;
        }
      } catch {
        // Defensive: if toJSON throws, fall back to default behaviour.
      }
    }
    if (includeStack) {
      Object.defineProperty(out, 'stack', { value: value.stack, writable: true, configurable: true });
    }
    // Register in `seen` BEFORE recursing so cycles (incl. self-referential
    // `cause`) terminate.
    seen.set(value, out);
    const outRecord = out as unknown as Record<string, unknown>;
    if (value.cause !== undefined) outRecord.cause = deepCloneForRun(value.cause, seen);
    for (const key of Object.keys(value)) {
      outRecord[key] = deepCloneForRun(errRecord[key], seen);
    }
    return out;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      out[i] = deepCloneForRun(value[i], seen);
    }
    return out;
  }

  // Preserve the prototype so class instances stay recognizable to consumers
  // (e.g. `DefaultStepResult` in the agent loop, anything that uses `instanceof`
  // or Vitest's snapshot serializer which prints the class name) and so
  // null-prototype dictionaries (`Object.create(null)`) keep their null proto
  // rather than silently becoming plain `{}`. Builtins with internal slots
  // (Map/Set/RegExp/typed arrays/Date/Error) are handled explicitly above, so
  // the only objects reaching here are plain objects and plain data-holder
  // class instances — `Object.create(proto)` + an own-property copy reproduces
  // those faithfully.
  const proto = Object.getPrototypeOf(value);
  const out: Record<string, unknown> =
    proto === Object.prototype ? {} : (Object.create(proto) as Record<string, unknown>);
  seen.set(value, out);
  // `Object.keys` includes keys whose value is `undefined`, so explicitly-undefined
  // properties are preserved (unlike a JSON round-trip).
  for (const key of Object.keys(value as object)) {
    out[key] = deepCloneForRun((value as Record<string, unknown>)[key], seen);
  }
  return out;
}

function storedHeader(
  record: { header: WorkflowRunHeader; lastSeq: number; runToken?: string; startStateSeq: number } & StoredStateColumns,
): StoredWorkflowRunHeader {
  return {
    header: cloneRunData(record.header),
    lastSeq: record.lastSeq,
    runToken: record.runToken,
    startStateSeq: record.startStateSeq,
    stateSeq: record.stateSeq,
    statePatchCount: record.statePatchCount,
    statePatchBytes: record.statePatchBytes,
    stateBytes: record.stateBytes,
  };
}

/**
 * A snapshot reduced to what `listWorkflowRuns({ summary: true })` returns: `status` and
 * `timestamp` when set, and `parentWorkflow` only when both of its IDs are non-empty strings.
 * A missing snapshot reduces to `{}`.
 */
function summarySnapshot(snapshot: unknown): WorkflowRunState {
  const source = (snapshot !== null && typeof snapshot === 'object' ? snapshot : {}) as Partial<WorkflowRunState>;
  const { status, timestamp, parentWorkflow } = source;
  const summary: Record<string, unknown> = {};

  if (status !== undefined && status !== null) {
    summary.status = status;
  }

  if (timestamp !== undefined && timestamp !== null) {
    summary.timestamp = timestamp;
  }

  const workflowId = parentWorkflow?.workflowId;
  const runId = parentWorkflow?.runId;
  if (typeof workflowId === 'string' && workflowId !== '' && typeof runId === 'string' && runId !== '') {
    summary.parentWorkflow = { workflowId, runId };
  }

  return summary as unknown as WorkflowRunState;
}

export class WorkflowsInMemory extends WorkflowsStorage {
  private db: InMemoryDB;

  constructor({ db }: { db: InMemoryDB }) {
    super();
    this.db = db;
  }

  /** @internal See `InMemoryMemory.__inMemoryDb`. */
  get __inMemoryDb(): InMemoryDB {
    return this.db;
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsRunJournal(): boolean {
    return true;
  }

  supportsVersionedRunStatus(): boolean {
    return true;
  }

  supportsAppendHeaderPatch(): boolean {
    return true;
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  async dangerouslyClearAll(): Promise<void> {
    this.db.workflows.clear();
    this.db.workflowRunHeaders.clear();
    this.db.workflowRunEntries.clear();
    this.db.runOwners.clear();
  }

  private getWorkflowKey(workflowName: string, runId: string): string {
    return `${workflowName}-${runId}`;
  }

  /**
   * A storage v2 run's state, latest or as of `at`, with its `state-base` resolved recursively.
   * `{}` when the run isn't stored. Not cloned.
   */
  private stateOf(workflowName: string, runId: string, at?: StateVersion): Record<string, any> {
    const key = this.getWorkflowKey(workflowName, runId);
    if (!this.db.workflowRunHeaders.has(key)) return {};
    const entries = this.db.workflowRunEntries.get(key) ?? [];
    const ref = stateBaseOf(entries, at);
    const base = ref ? this.stateOf(ref.workflowName, ref.runId, ref) : undefined;
    return materializeState(entries, { at, base });
  }

  /**
   * Whether a run's state version is still stored: its draft entry, or for a stored version a
   * full state or state base at or below it (a checkpoint drops the old ones unless `stateShared`).
   * A version past the run's `lastSeq` isn't written yet, so a run can only build on state that
   * existed before it, and state bases can't form a loop.
   */
  private hasStateVersion(ref: StateRef): boolean {
    const key = this.getWorkflowKey(ref.workflowName, ref.runId);
    const header = this.db.workflowRunHeaders.get(key);
    if (!header || ref.seq > header.lastSeq) return false;
    return (this.db.workflowRunEntries.get(key) ?? []).some(entry =>
      ref.draft
        ? entry.kind === 'state-draft' && entry.seq === ref.seq
        : (entry.kind === 'state' || entry.kind === 'state-base') && entry.seq <= ref.seq,
    );
  }

  /**
   * Before a run is deleted, store the full state in place of every `state-base` entry built on it,
   * so the runs built on it keep reading the same state.
   */
  private detachStateChildren(workflowName: string, runId: string): void {
    for (const entries of this.db.workflowRunEntries.values()) {
      entries.forEach((entry, i) => {
        if (entry.kind !== 'state-base') return;
        if (entry.base.workflowName !== workflowName || entry.base.runId !== runId) return;
        const state = cloneRunData(this.stateOf(workflowName, runId, entry.base));
        entries[i] = { seq: entry.seq, kind: 'state', state };
      });
    }
  }

  /** A storage v2 run as a v1 row, with its state rebuilt from the entries. Not cloned. */
  private materializedRow(
    key: string,
  ): (StorageWorkflowRun & { snapshot: WorkflowRunState; storageVersion: 2 }) | null {
    const record = this.db.workflowRunHeaders.get(key);
    if (!record) return null;
    const entries = this.db.workflowRunEntries.get(key) ?? [];
    const ref = stateBaseOf(entries);
    const base = ref ? this.stateOf(ref.workflowName, ref.runId, ref) : undefined;
    return {
      workflow_name: record.workflow_name,
      run_id: record.run_id,
      resourceId: record.resourceId,
      snapshot: materializeWorkflowRun(record.header, entries, base),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      storageVersion: 2,
    };
  }

  /** v1 rows, then v2 rows, optionally narrowed before v2 state is rebuilt. */
  private allRows(
    include: (row: { workflow_name: string; run_id: string }) => boolean = () => true,
  ): Array<StorageWorkflowRun & { storageVersion?: 2 }> {
    const rows: Array<StorageWorkflowRun & { storageVersion?: 2 }> = Array.from(this.db.workflows.values()).filter(
      include,
    );
    for (const [key, record] of this.db.workflowRunHeaders) {
      if (include(record)) rows.push(this.materializedRow(key)!);
    }
    return rows;
  }

  // Every ownership operation and fenced write below checks and writes without
  // awaiting in between, which makes each one atomic on the single JS thread.

  supportsRunFencing(): boolean {
    return true;
  }

  private ownershipRecord(runId: string): RunOwnershipRecord | null {
    const owner = this.db.runOwners.get(runId);
    if (!owner) return null;
    return {
      runId,
      generation: owner.generation,
      ownerId: owner.ownerId,
      leaseExpiresAt: owner.leaseExpiresAt ? new Date(owner.leaseExpiresAt) : null,
      live: !!owner.leaseExpiresAt && owner.leaseExpiresAt.getTime() > Date.now(),
      updatedAt: new Date(owner.updatedAt),
    };
  }

  private assertFence(explicit: RunFence | undefined, runId: string, operation: string): void {
    const fence = resolveRunFence(this, explicit, runId);
    if (fence && !matchesRunFence(this.db.runOwners.get(fence.runId), fence)) {
      throw new RunFenceConflictError(fence, operation);
    }
  }

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    const current = this.ownershipRecord(runId);
    if (expectedGeneration !== undefined && (current?.generation ?? 0) !== expectedGeneration) {
      return { acquired: false, record: current };
    }
    if (current?.live && !force) {
      return { acquired: false, record: current };
    }
    const now = Date.now();
    this.db.runOwners.set(runId, {
      generation: current ? current.generation + 1 : Math.max(1, now),
      ownerId,
      leaseExpiresAt: new Date(now + leaseMs),
      updatedAt: new Date(now),
    });
    return { acquired: true, record: this.ownershipRecord(runId)! };
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    const owner = this.db.runOwners.get(fence.runId);
    if (!owner?.leaseExpiresAt || !matchesRunFence(owner, fence)) {
      return { renewed: false, record: this.ownershipRecord(fence.runId) };
    }
    const now = Date.now();
    owner.leaseExpiresAt = new Date(now + leaseMs);
    owner.updatedAt = new Date(now);
    return { renewed: true, record: this.ownershipRecord(fence.runId)! };
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    const owner = this.db.runOwners.get(fence.runId);
    if (!owner || !matchesRunFence(owner, fence)) return false;
    owner.leaseExpiresAt = null;
    owner.updatedAt = new Date();
    return true;
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    return this.ownershipRecord(runId);
  }

  /** Reads every record in one pass, so the batch sees a single moment of the store. */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    for (const runId of runIds) {
      const record = this.ownershipRecord(runId);
      if (record) {
        records.set(runId, record);
      }
    }

    return records;
  }

  /**
   * Merges one step's result into a v1 run's snapshot and returns the run's step results.
   * Moves the run's `updatedAt`.
   */
  async updateWorkflowResults({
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
    state?: Record<string, any>;
    fence?: RunFence;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    this.assertFence(fence, runId, 'updateWorkflowResults');
    const key = this.getWorkflowKey(workflowName, runId);
    const run = this.db.workflows.get(key);

    if (!run) {
      if (this.db.workflowRunHeaders.has(key)) {
        throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${runId})`);
      }
      return {};
    }

    let snapshot: WorkflowRunState;
    if (!run.snapshot) {
      snapshot = createEmptyWorkflowSnapshot(run.run_id);

      this.db.workflows.set(key, {
        ...run,
        snapshot,
      });
    } else {
      snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
    }

    if (!snapshot || !snapshot?.context) {
      throw new Error(`Snapshot not found for runId ${runId}`);
    }

    const context = mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });

    // Like the persistent stores, this write moves `updatedAt`, so it tells when the run last made progress.
    this.db.workflows.set(key, {
      ...run,
      snapshot: snapshot,
      updatedAt: new Date(),
    });

    return cloneRunData(context);
  }

  /**
   * Patches a run's state, v1 or storage v2. With `opts.expectedStatus`, only when the stored
   * status matches. Returns the updated snapshot, or undefined when nothing was written. A write
   * moves the run's `updatedAt`.
   */
  async updateWorkflowState({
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
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined> {
    this.assertFence(fence, runId, 'updateWorkflowState');
    const key = this.getWorkflowKey(workflowName, runId);

    const record = storageVersion === 1 ? undefined : this.db.workflowRunHeaders.get(key);
    if (record) {
      const { expectedStatus, ...patch } = opts;
      if (!matchesExpectedWorkflowStatus(record.header.status, expectedStatus)) {
        return;
      }
      record.header = { ...record.header, ...cloneRunData(patch) };
      record.updatedAt = new Date();
      return cloneRunData(this.materializedRow(key)!.snapshot);
    }
    if (storageVersion === 2) {
      return;
    }

    const run = this.db.workflows.get(key);

    if (!run) {
      return;
    }

    let snapshot: WorkflowRunState;
    if (!run.snapshot) {
      snapshot = createEmptyWorkflowSnapshot(run.run_id);

      this.db.workflows.set(key, {
        ...run,
        snapshot,
      });
    } else {
      snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
    }

    if (!snapshot || !snapshot?.context) {
      throw new Error(`Snapshot not found for runId ${runId}`);
    }

    const { expectedStatus, ...state } = opts;
    if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) {
      return;
    }

    snapshot = { ...snapshot, ...state };
    this.db.workflows.set(key, {
      ...run,
      // The engine keeps changing its routing objects after the write; a persistent store keeps
      // them as they were when written.
      snapshot: {
        ...snapshot,
        ...(state.activePaths && { activePaths: [...state.activePaths] }),
        ...(state.activeStepsPath && { activeStepsPath: cloneRunData(state.activeStepsPath) }),
      },
      updatedAt: new Date(),
    });

    return snapshot;
  }

  async loadWorkflowRunHeader({
    workflowName,
    runId,
  }: {
    workflowName: string;
    runId: string;
  }): Promise<StoredWorkflowRunHeader | null> {
    const record = this.db.workflowRunHeaders.get(this.getWorkflowKey(workflowName, runId));
    if (!record) return null;
    return { ...storedHeader(record), ...(record.resourceId !== undefined && { resourceId: record.resourceId }) };
  }

  async loadWorkflowRun({
    workflowName,
    runId,
    successfulSteps,
  }: {
    workflowName: string;
    runId: string;
    successfulSteps: 'full' | 'summary';
  }): Promise<StoredWorkflowRun | null> {
    const key = this.getWorkflowKey(workflowName, runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (!record) return null;

    const latest: Map<string, any> = latestStepResults(this.db.workflowRunEntries.get(key) ?? []);

    const steps: StoredWorkflowRun['steps'] = {};
    const summarizedStepIds: string[] = [];
    for (const [stepId, result] of latest) {
      // `input` is the run's input, not a step result.
      if (successfulSteps === 'summary' && stepId !== 'input' && result?.status === 'success') {
        // Clone only the summary, never the data the summary leaves out.
        steps[stepId] = cloneRunData(summarizeStepResult(result));
        summarizedStepIds.push(stepId);
      } else {
        steps[stepId] = cloneRunData(result);
      }
    }
    return {
      ...storedHeader(record),
      state: cloneRunData(this.stateOf(workflowName, runId)),
      steps,
      summarizedStepIds,
    };
  }

  async loadWorkflowRunSteps({
    workflowName,
    runId,
    stepIds,
    upToSeq,
    expectedLastSeq,
    expectedRunToken,
  }: {
    workflowName: string;
    runId: string;
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): Promise<Record<string, StepResult<any, any, any, any>> | null> {
    const key = this.getWorkflowKey(workflowName, runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (
      !record ||
      (expectedLastSeq !== undefined && record.lastSeq !== expectedLastSeq) ||
      (expectedRunToken !== undefined && record.runToken !== expectedRunToken)
    )
      return null;
    let entries = this.db.workflowRunEntries.get(key) ?? [];
    if (upToSeq !== undefined) entries = entries.filter(entry => entry.seq <= upToSeq);
    const steps = Object.fromEntries(latestStepResults(entries, new Set(stepIds)));
    return cloneRunData(steps as Record<string, StepResult<any, any, any, any>>);
  }

  /** One method body with no awaits, so no write lands between the header and the step read. */
  async loadWorkflowRunStep({
    workflowName,
    runId,
    stepId,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
  }): Promise<(StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null> {
    const key = this.getWorkflowKey(workflowName, runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (!record) return null;
    const steps = Object.fromEntries(latestStepResults(this.db.workflowRunEntries.get(key) ?? [], new Set([stepId])));
    return {
      ...storedHeader(record),
      ...(record.resourceId !== undefined && { resourceId: record.resourceId }),
      steps: cloneRunData(steps as Record<string, StepResult<any, any, any, any>>),
    };
  }

  /**
   * Patches a storage v2 run's header. With `opts.expectedStatus`, only when the stored status
   * matches. Returns the updated header, or undefined when the run isn't stored or the status
   * didn't match. A write moves the run's `updatedAt`.
   */
  async updateWorkflowRunHeader({
    workflowName,
    runId,
    opts,
    fence,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<StoredWorkflowRunHeader | undefined> {
    this.assertFence(fence, runId, 'updateWorkflowRunHeader');
    const record = this.db.workflowRunHeaders.get(this.getWorkflowKey(workflowName, runId));
    if (!record) return;
    const { expectedStatus, ...patch } = opts;
    if (!matchesExpectedWorkflowStatus(record.header.status, expectedStatus)) return;
    record.header = { ...record.header, ...cloneRunData(patch) };
    record.updatedAt = new Date();
    return storedHeader(record);
  }

  async writeWorkflowRunCheckpoint(args: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    header: WorkflowRunHeader;
    steps: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    stateBase?: StateRef;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedRunToken?: string;
  }): Promise<{ lastSeq: number; runToken?: string } | null> {
    this.assertFence(args.fence, args.runId, 'writeWorkflowRunCheckpoint');
    const stored = this.db.workflowRunHeaders.get(this.getWorkflowKey(args.workflowName, args.runId));
    if (stored && args.expectedRunToken !== undefined && stored.runToken !== args.expectedRunToken) return null;
    const record = this.writeRunEntries({ ...args, append: false });
    return record && { lastSeq: record.lastSeq, runToken: record.runToken };
  }

  async appendWorkflowRunEntries(
    args: {
      workflowName: string;
      runId: string;
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startStateSeq?: number;
      fence?: RunFence;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    } & WorkflowRunAppendHeader,
  ): Promise<WorkflowRunAppendResult | null> {
    this.assertFence(args.fence, args.runId, 'appendWorkflowRunEntries');
    const { headerPatch, ...write } = args;
    if (headerPatch && write.header) throw new Error('A header patch applies to header-less appends');
    const record = this.writeRunEntries({ ...write, append: true });
    if (!record) return null;
    const { lastSeq, runToken } = record;
    // Applied before the next await, so no other write lands between the append and the patch.
    let patched: Pick<WorkflowRunAppendResult, 'headerApplied' | 'header'> = {};
    if (headerPatch) {
      const { expectedStatus, ...patch } = headerPatch;
      const headerApplied = matchesExpectedWorkflowStatus(record.header.status, expectedStatus);
      if (headerApplied) record.header = { ...record.header, ...cloneRunData(patch) };
      patched = { headerApplied, header: cloneRunData(record.header) };
    }
    if (!write.header) {
      await this.checkpointStateIfDue({ workflowName: args.workflowName, runId: args.runId, columns: { ...record } });
    }
    return { lastSeq, runToken, ...patched };
  }

  async mergeWorkflowRunStepResult({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    statePatch,
    fence,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    this.assertFence(fence, runId, 'mergeWorkflowRunStepResult');
    const key = this.getWorkflowKey(workflowName, runId);
    if (!this.db.workflowRunHeaders.has(key)) return null;
    const existing = latestStepResults(this.db.workflowRunEntries.get(key) ?? [], new Set([stepId])).get(stepId) as
      | StepResult<any, any, any, any>
      | undefined;
    const merged = cloneRunData(mergeStepResult(existing, result));
    // Reads and writes without awaiting in between, so concurrent merges into one step serialize.
    const record = this.writeRunEntries({
      workflowName,
      runId,
      steps: { [stepId]: merged },
      statePatch,
      requestContext,
      append: true,
    })!;
    const { lastSeq } = record;
    await this.checkpointStateIfDue({ workflowName, runId, columns: { ...record } });
    return { lastSeq, result: cloneRunData(merged) };
  }

  async loadWorkflowRunState({
    workflowName,
    runId,
    seq,
    keys,
  }: {
    workflowName: string;
    runId: string;
    seq?: number;
    keys?: string[];
  }): Promise<Record<string, any> | null> {
    if (!this.db.workflowRunHeaders.has(this.getWorkflowKey(workflowName, runId))) return null;
    const state = this.stateOf(workflowName, runId, seq === undefined ? undefined : { seq });
    // Clone only the picked keys, never the ones left out.
    return cloneRunData(pickStateKeys(state, keys));
  }

  protected async writeStateCheckpoint({
    workflowName,
    runId,
    stateSeq,
    state,
  }: {
    workflowName: string;
    runId: string;
    stateSeq: number;
    state: Record<string, any>;
  }): Promise<void> {
    const key = this.getWorkflowKey(workflowName, runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (record?.stateSeq !== stateSeq) return;
    const seq = ++record.lastSeq;
    const entries = this.db.workflowRunEntries.get(key) ?? [];
    entries.push({ seq, kind: 'state', state: storedJson(state) });
    this.db.workflowRunEntries.set(key, entries);
    Object.assign(record, applyStateColumnsWrite(record, stateColumnsWrite({ state }, false), seq));
  }

  async appendWorkflowRunStateDraft(
    args: { workflowName: string; runId: string } & (
      | { on: StateVersion; ops: StatePatchOp[] }
      | { state: Record<string, any> }
    ),
  ): Promise<{ seq: number }> {
    this.assertFence(undefined, args.runId, 'appendWorkflowRunStateDraft');
    const key = this.getWorkflowKey(args.workflowName, args.runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (!record) throw new Error(`Storage v2 run ${args.workflowName}/${args.runId} is not stored`);
    const seq = ++record.lastSeq;
    record.stateShared = true;
    const entries = this.db.workflowRunEntries.get(key) ?? [];
    entries.push(
      'state' in args
        ? { seq, kind: 'state-draft', state: storedJson(args.state) }
        : { seq, kind: 'state-draft', on: { ...args.on }, ops: storedJson(args.ops) },
    );
    this.db.workflowRunEntries.set(key, entries);
    return { seq };
  }

  async dropUnusedStateEntries({
    workflowName,
    runId,
    expectedLastSeq,
    expectedRunToken,
    protectDraftSeqs,
  }: {
    workflowName: string;
    runId: string;
    expectedLastSeq: number;
    expectedRunToken?: string;
    protectDraftSeqs?: readonly number[];
  }): Promise<void> {
    const key = this.getWorkflowKey(workflowName, runId);
    const record = this.db.workflowRunHeaders.get(key);
    if (!record || record.lastSeq !== expectedLastSeq) return;
    if (expectedRunToken !== undefined && record.runToken !== expectedRunToken) return;
    // A protected draft counts as referenced: its child's linking write may not have landed yet.
    const refs: StateVersion[] = (protectDraftSeqs ?? []).map(seq => ({ seq, draft: true }));
    for (const entries of this.db.workflowRunEntries.values()) {
      for (const entry of entries) {
        if (entry.kind === 'state-base' && entry.base.workflowName === workflowName && entry.base.runId === runId) {
          refs.push(entry.base);
        }
      }
    }
    const entries = this.db.workflowRunEntries.get(key) ?? [];
    const unused = new Set(unusedStateEntries(entries, record.startStateSeq, refs));
    if (unused.size)
      this.db.workflowRunEntries.set(
        key,
        entries.filter(entry => !unused.has(entry.seq)),
      );
  }

  /**
   * Writes the header (or with none, merges `requestContext` into the stored one) and one entry per
   * step and step patch, then the state, state base or state patch. A checkpoint first drops the old
   * step entries and starts the state over (`{}` when it carries none). It drops the old state
   * entries too, unless another run's state builds on this run's (`stateShared`), which can name an
   * earlier version. Returns the stored record. Writes nothing, returning null, without a header
   * when the run isn't stored, or when the stored run's status doesn't match `expectedStatus`.
   * Throws when the state base isn't stored.
   */
  private writeRunEntries({
    workflowName,
    runId,
    resourceId,
    header,
    requestContext,
    steps,
    stepPatches,
    state,
    stateBase,
    statePatch,
    startStateSeq,
    expectedStatus,
    append,
  }: {
    workflowName: string;
    runId: string;
    steps: Record<string, StepResult<any, any, any, any>>;
    stepPatches?: Record<string, StatePatchOp[]>;
    state?: Record<string, any>;
    stateBase?: StateRef;
    statePatch?: StatePatchOp[];
    startStateSeq?: number;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    append: boolean;
  } & WorkflowRunAppendHeader) {
    const key = this.getWorkflowKey(workflowName, runId);
    const existing = this.db.workflowRunHeaders.get(key);
    if (!existing && !header) return null;
    if (existing && !matchesExpectedWorkflowStatus(existing.header.status, expectedStatus)) return null;
    if (state === undefined && stateBase !== undefined && !this.hasStateVersion(stateBase)) {
      throw new Error(
        `Workflow run ${workflowName}/${runId} builds on state version ${stateBase.seq} of ${stateBase.workflowName}/${stateBase.runId}, which is not stored`,
      );
    }
    const now = new Date();
    let seq = existing?.lastSeq ?? 0;
    const previous = this.db.workflowRunEntries.get(key) ?? [];
    // An appended step entry replaces the step's earlier entries, so they are deleted; it keeps the
    // step's first-write position as `firstSeq`.
    const firstSeqs = new Map<string, number>();
    const kept: WorkflowRunEntry[] = append
      ? previous.filter(entry => {
          if ((entry.kind !== 'step' && entry.kind !== 'step-patch') || !Object.hasOwn(steps, entry.stepId))
            return true;
          if (entry.kind === 'step') {
            firstSeqs.set(entry.stepId, Math.min(entry.firstSeq ?? entry.seq, firstSeqs.get(entry.stepId) ?? Infinity));
          }
          return false;
        })
      : existing?.stateShared
        ? previous.filter(entry => entry.kind !== 'step' && entry.kind !== 'step-patch')
        : [];
    // Build the new entries, the header and the state columns before storing any of them: cloning a
    // step result or serializing the state or a patch can throw, and a throw must not leave the
    // journal holding entries the header doesn't count, whose sequence numbers the next append
    // would hand out again.
    const added: WorkflowRunEntry[] = [];
    for (const [stepId, result] of Object.entries(steps)) {
      const firstSeq = firstSeqs.get(stepId);
      added.push({
        seq: ++seq,
        kind: 'step',
        stepId,
        result: cloneRunData(result),
        ...(firstSeq !== undefined && { firstSeq }),
      });
    }
    for (const [stepId, ops] of Object.entries(stepPatches ?? {})) {
      added.push({ seq: ++seq, kind: 'step-patch', stepId, ops: cloneRunData(ops) });
    }
    let sharedBase: ReturnType<InMemoryDB['workflowRunHeaders']['get']>;
    if (state !== undefined) {
      added.push({ seq: ++seq, kind: 'state', state: storedJson(state) });
    } else if (stateBase !== undefined) {
      added.push({ seq: ++seq, kind: 'state-base', base: { ...stateBase } });
      sharedBase = this.db.workflowRunHeaders.get(this.getWorkflowKey(stateBase.workflowName, stateBase.runId));
    } else if (!append) {
      added.push({ seq: ++seq, kind: 'state', state: {} });
    }
    if (state === undefined && statePatch !== undefined) {
      added.push({ seq: ++seq, kind: 'state-patch', ops: storedJson(statePatch) });
    }
    const storedHeader = header
      ? storedRunHeader(header)
      : {
          ...existing!.header,
          ...(requestContext && {
            requestContext: { ...existing!.header.requestContext, ...storedJson(requestContext) },
          }),
        };
    const stateColumns = applyStateColumnsWrite(
      existing,
      stateColumnsWrite({ state, stateBase, statePatch }, !append),
      seq,
    );
    const runToken = existing?.runToken ?? randomUUID();
    const record = {
      workflow_name: workflowName,
      run_id: runId,
      resourceId: resourceId ?? existing?.resourceId,
      header: storedHeader,
      lastSeq: seq,
      runToken,
      // A checkpoint's state entries come last, so its start state is the state as of its last entry.
      startStateSeq: append ? (startStateSeq ?? existing?.startStateSeq ?? 0) : seq,
      stateShared: existing?.stateShared,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...stateColumns,
    };
    kept.push(...added);
    if (sharedBase) sharedBase.stateShared = true;
    this.db.workflowRunHeaders.set(key, record);
    this.db.workflowRunEntries.set(key, kept);
    return record;
  }

  async persistWorkflowSnapshot({
    workflowName,
    runId,
    resourceId,
    snapshot,
    createdAt,
    updatedAt,
    fence,
    expectedStatus,
  }: {
    workflowName: string;
    runId: string;
    resourceId?: string;
    snapshot: WorkflowRunState;
    createdAt?: Date;
    updatedAt?: Date;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
  }): Promise<boolean> {
    this.assertFence(fence, runId, 'persistWorkflowSnapshot');
    const key = this.getWorkflowKey(workflowName, runId);
    const now = new Date();
    const existing = this.db.workflows.get(key);
    if (existing?.snapshot && !matchesExpectedWorkflowStatus(this.snapshotStatus(existing), expectedStatus)) {
      return false;
    }
    const data: StorageWorkflowRun = {
      workflow_name: workflowName,
      run_id: runId,
      // A re-persist without a resourceId (e.g. resume) must not erase a
      // previously-set value. Matches the persistent stores' COALESCE upserts.
      resourceId: resourceId ?? existing?.resourceId,
      snapshot,
      // Preserve the original creation time when re-persisting an existing run; only set it
      // on first insert. Otherwise listWorkflowRuns ordering and date filters drift to the
      // last activity time. Matches the persistent stores (pg/mysql/mongodb/libsql).
      createdAt: createdAt ?? existing?.createdAt ?? now,
      updatedAt: updatedAt ?? now,
    };

    this.db.workflows.set(key, data);
    return true;
  }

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
    const key = this.getWorkflowKey(workflowName, runId);
    // Looks in both stores, storage v2 first, as `loadWorkflowSnapshot` does.
    if (storageVersion !== 1) {
      const record = this.db.workflowRunHeaders.get(key);
      if (record || storageVersion === 2) return record?.header.status ?? null;
    }
    const run = this.db.workflows.get(key);
    return run?.snapshot ? (this.snapshotStatus(run) ?? null) : null;
  }

  private snapshotStatus(run: StorageWorkflowRun): WorkflowRunStatus | undefined {
    const snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
    return snapshot?.status;
  }

  async loadWorkflowSnapshot({
    workflowName,
    runId,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | null> {
    const key = this.getWorkflowKey(workflowName, runId);
    const v2 = storageVersion === 1 ? null : this.materializedRow(key);
    if (v2) {
      return cloneRunData(v2.snapshot);
    }
    const run = storageVersion === 2 ? undefined : this.db.workflows.get(key);

    if (!run) {
      return null;
    }

    const snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
    // Return a deep copy to prevent mutation
    return snapshot ? cloneRunData(snapshot) : null;
  }

  /**
   * Lists v1 and v2 runs, newest first. With `summary`, each returned snapshot keeps only its
   * status, timestamp and parent run, and the stored snapshot is not cloned.
   */
  async listWorkflowRuns({
    workflowName,
    fromDate,
    toDate,
    perPage,
    page,
    resourceId,
    threadId,
    status,
    summary,
  }: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    if (page !== undefined && page < 0) {
      throw new Error('page must be >= 0');
    }

    let runs = this.allRows(row => !workflowName || row.workflow_name === workflowName);

    if (status) {
      runs = runs.filter((run: any) => {
        let snapshot: WorkflowRunState | string = run?.snapshot!;

        if (!snapshot) {
          return false;
        }

        if (typeof snapshot === 'string') {
          try {
            snapshot = JSON.parse(snapshot) as WorkflowRunState;
          } catch {
            return false;
          }
        } else {
          snapshot = cloneRunData(snapshot) as WorkflowRunState;
        }

        return snapshot.status === status;
      });
    }

    if (fromDate && toDate) {
      runs = runs.filter(
        (run: any) =>
          new Date(run.createdAt).getTime() >= fromDate.getTime() &&
          new Date(run.createdAt).getTime() <= toDate.getTime(),
      );
    } else if (fromDate) {
      runs = runs.filter((run: any) => new Date(run.createdAt).getTime() >= fromDate.getTime());
    } else if (toDate) {
      runs = runs.filter((run: any) => new Date(run.createdAt).getTime() <= toDate.getTime());
    }
    if (resourceId) runs = runs.filter((run: any) => run.resourceId === resourceId);
    if (threadId) {
      runs = runs.filter((run: any) => {
        let snapshot: WorkflowRunState | string = run?.snapshot!;

        if (!snapshot) {
          return false;
        }

        if (typeof snapshot === 'string') {
          try {
            snapshot = JSON.parse(snapshot) as WorkflowRunState;
          } catch {
            return false;
          }
        }

        return getSnapshotMemoryInfo(snapshot)?.threadId === threadId;
      });
    }

    const total = runs.length;

    // Sort by createdAt
    runs.sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Apply pagination
    if (perPage !== undefined && page !== undefined) {
      // Use MAX_SAFE_INTEGER as default to maintain "no pagination" behavior when undefined
      const normalizedPerPage = normalizePerPage(perPage, Number.MAX_SAFE_INTEGER);
      const offset = page * normalizedPerPage;
      const start = offset;
      const end = start + normalizedPerPage;
      runs = runs.slice(start, end);
    }

    const parsedRuns = runs.map((run: any) => {
      // A parsed string is already a copy; a stored object is cloned unless summary mode reduces
      // it. The reduction comes last because the status and thread filters read the full snapshot.
      let snapshot = typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : run.snapshot;
      if (summary) {
        snapshot = summarySnapshot(snapshot);
      } else if (typeof run.snapshot !== 'string') {
        snapshot = cloneRunData(snapshot);
      }

      return {
        ...run,
        snapshot,
        createdAt: new Date(run.createdAt),
        updatedAt: new Date(run.updatedAt),
        runId: run.run_id,
        workflowName: run.workflow_name,
        resourceId: run.resourceId,
      };
    });

    return { runs: parsedRuns as WorkflowRun[], total };
  }

  async getWorkflowRunById({
    runId,
    workflowName,
    storageVersion,
  }: {
    runId: string;
    workflowName?: string;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRun | null> {
    // `workflowName` is optional in the storage contract. The pg/libsql adapters
    // match by `runId` alone when it is omitted and return the most recent run
    // (ORDER BY createdAt DESC LIMIT 1), so mirror that here.
    const run = this.allRows(r => r.run_id === runId && (!workflowName || r.workflow_name === workflowName))
      .filter(r => !storageVersion || (r.storageVersion ?? 1) === storageVersion)
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];

    if (!run) return null;

    // Return a deep copy to prevent mutation
    const parsedRun = {
      ...run,
      snapshot: typeof run.snapshot === 'string' ? JSON.parse(run.snapshot) : cloneRunData(run.snapshot),
      createdAt: new Date(run.createdAt),
      updatedAt: new Date(run.updatedAt),
      runId: run.run_id,
      workflowName: run.workflow_name,
      resourceId: run.resourceId,
    };

    return parsedRun as WorkflowRun;
  }

  supportsGuardedRunDeletes(): boolean {
    return true;
  }

  async deleteWorkflowRunById({
    runId,
    workflowName,
    storageVersion,
    fence,
    expectedStatus,
    expectedGuardedOnlySnapshotId,
  }: {
    runId: string;
    workflowName: string;
    storageVersion?: 1 | 2;
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedGuardedOnlySnapshotId?: string;
  }): Promise<void> {
    this.assertFence(fence, runId, 'deleteWorkflowRunById');
    const key = this.getWorkflowKey(workflowName, runId);
    if (expectedStatus !== undefined || expectedGuardedOnlySnapshotId !== undefined) {
      const header = storageVersion === 1 ? undefined : this.db.workflowRunHeaders.get(key)?.header;
      const stored = storageVersion === 2 ? undefined : this.db.workflows.get(key)?.snapshot;
      const snapshot = typeof stored === 'string' ? (JSON.parse(stored) as WorkflowRunState) : stored;
      for (const record of [header, snapshot]) {
        if (!record) continue;
        if (expectedStatus !== undefined && !matchesExpectedWorkflowStatus(record.status, expectedStatus)) return;
        if (
          expectedGuardedOnlySnapshotId !== undefined &&
          record.guardedOnlySnapshotId !== expectedGuardedOnlySnapshotId
        ) {
          return;
        }
      }
    }
    if (storageVersion !== 2) this.db.workflows.delete(key);
    if (storageVersion === 1) return;
    this.detachStateChildren(workflowName, runId);
    this.db.workflowRunHeaders.delete(key);
    this.db.workflowRunEntries.delete(key);
  }
}
