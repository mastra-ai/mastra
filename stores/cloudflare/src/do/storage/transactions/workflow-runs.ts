// Kept identical in stores/cloudflare-d1/src/storage/transactions and stores/cloudflare/src/do/storage/transactions.
import {
  assertWorkflowStepGuard,
  isWorkflowStepConflictError,
  latestStepResults,
  matchesExpectedWorkflowStatus,
  materializeState,
  materializeWorkflowRun,
  mergeStepResult,
  mergeWorkflowStepResult,
  pickStateKeys,
  stateBaseOf,
  stateColumnsWrite,
  STEP_RESULT_SUMMARY_FIELDS,
  summarizeStepResult,
  unusedStateEntries,
  WORKFLOW_RUNS_SCHEMA,
  WorkflowStepConflictError,
} from '@mastra/core/storage';
import type {
  StateColumnsWrite,
  StatePatchOp,
  StateRef,
  StateVersion,
  StorageColumn,
  StoredStateColumns,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  UpdateWorkflowStateOptions,
  WorkflowRunAppendHeader,
  WorkflowRunEntry,
  WorkflowRunHeader,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { SqlCondition, SqlParam } from '../sql-builder';
import { read } from './plan';
import type { Row, Statement, TransactionBody, TransactionPlan } from './plan';

type AnyStepResult = StepResult<any, any, any, any>;
type ExpectedStatus = WorkflowRunStatus | WorkflowRunStatus[];

export interface RunKey {
  workflowName: string;
  runId: string;
}

export interface StepGuards {
  startGuard?: WorkflowStepStartGuard;
  completionGuard?: WorkflowStepCompletionGuard;
}

export interface CheckpointArgs extends RunKey {
  resourceId?: string;
  threadId?: string;
  header: WorkflowRunHeader;
  steps: Record<string, AnyStepResult>;
  state?: Record<string, any>;
  stateBase?: StateRef;
  statePatch?: StatePatchOp[];
  expectedStatus?: ExpectedStatus;
  expectedLastTriggerEventId?: string | null;
  requireStoredRun?: boolean;
  expectedRunToken?: string;
}

export type AppendArgs = RunKey &
  StepGuards & {
    steps: Record<string, AnyStepResult>;
    stepPatches?: Record<string, StatePatchOp[]>;
    state?: Record<string, any>;
    statePatch?: StatePatchOp[];
    startStateSeq?: number;
    expectedStatus?: ExpectedStatus;
  } & WorkflowRunAppendHeader;

/**
 * Accepts `WorkflowRunContinuingAppend` of core. Declared here, because the oldest core this package supports may not
 * export that type.
 */
export type ContinuingAppendArgs = RunKey &
  StepGuards & {
    steps: Record<string, AnyStepResult>;
    statePatch?: StatePatchOp[];
    requestContext?: Record<string, any>;
    headerPatch?: UpdateWorkflowStateOptions;
    continued: { stepId: string; eventId?: string };
  };

export interface MergeArgs extends RunKey {
  stepId: string;
  result: AnyStepResult;
  requestContext?: Record<string, any>;
  statePatch?: StatePatchOp[];
}

export type DraftArgs = RunKey & ({ on: StateVersion; ops: StatePatchOp[] } | { state: Record<string, any> });

export interface CleanupArgs extends RunKey {
  expectedLastSeq: number;
  expectedRunToken?: string;
  protectDraftSeqs?: readonly number[];
}

export interface DeleteArgs extends RunKey {
  storageVersion?: 1 | 2;
  expectedStatus?: ExpectedStatus;
  expectedGuardedOnlySnapshotId?: string;
}

/** A run as an append left it. */
export interface AppendedRun {
  lastSeq: number;
  runToken: string;
  columns: StoredStateColumns;
  /** Set when the append carried a header patch. */
  patched?: { headerApplied: boolean; header: WorkflowRunHeader };
}

interface EntryInput {
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: unknown;
}

/** The runs a body read, each with its `rev` (null when it wasn't stored). */
type SeenRuns = [workflowName: string, runId: string, rev: string | null][];

/**
 * Core's runs table plus `rev`, a random value every write to the run replaces. Core's columns don't show every
 * change: patching a header or starting to build on a run's state leaves its `lastSeq` alone. A random value also
 * tells a run apart from an earlier one with the same id.
 */
export const RUNS_TABLE_SCHEMA: Record<string, StorageColumn> = {
  ...WORKFLOW_RUNS_SCHEMA,
  rev: { type: 'text', nullable: false },
};

const THIS_RUN = 'workflow_name = ? AND run_id = ?';
const STATE_COLUMNS = 'stateSeq, statePatchCount, statePatchBytes, stateBytes';
const HEADER_COLUMNS = `header, lastSeq, startStateSeq, runToken, resourceId, rev, ${STATE_COLUMNS}`;
/** The run a `state-base` entry builds on. A lookup must repeat these expressions exactly to use their index. */
const BASE_WORKFLOW = `payload ->> '$.workflowName'`;
const BASE_RUN = `payload ->> '$.runId'`;

/** JSON of the entries one insert carries, in characters. Keeps the bound value far below D1's 2 MB limit. */
const ENTRIES_PER_INSERT_CHARS = 500_000;

export function runIndexes(tables: { snapshots: string; runs: string; entries: string }, prefix: string): string[] {
  const { snapshots, runs, entries } = tables;
  const index = (name: string, on: string) =>
    `CREATE INDEX IF NOT EXISTS ${prefix}mastra_workflow_${name}_idx ON ${on}`;
  return [
    index('runs_name_createdat', `${runs} (workflow_name, createdAt DESC)`),
    index('runs_threadid', `${runs} (threadId)`),
    index('runs_resourceid_createdat', `${runs} (resourceId, createdAt DESC)`),
    index('runs_status_createdat', `${runs} (status, createdAt DESC)`),
    index('run_entries_step', `${entries} (workflow_name, run_id, kind, step_id, seq)`),
    index('run_entries_state_base', `${entries} (${BASE_WORKFLOW}, ${BASE_RUN}) WHERE kind = 'state-base'`),
    index('snapshot_resourceid_createdat', `${snapshots} (resourceId, createdAt DESC)`),
  ];
}

/** The entries a write adds, in the order `materializeState` and the state columns rely on. */
function journalEntries(
  steps: Record<string, AnyStepResult>,
  { state, stateBase, statePatch }: Pick<CheckpointArgs, 'state' | 'stateBase' | 'statePatch'>,
  checkpoint: boolean,
  stepPatches: Record<string, StatePatchOp[]> = {},
): EntryInput[] {
  const entries: EntryInput[] = [];
  for (const [stepId, result] of Object.entries(steps))
    entries.push({ kind: 'step', step_id: stepId, payload: result });
  for (const [stepId, ops] of Object.entries(stepPatches)) {
    entries.push({ kind: 'step-patch', step_id: stepId, payload: ops });
  }
  if (state !== undefined) entries.push({ kind: 'state', step_id: null, payload: state });
  else if (stateBase !== undefined) entries.push({ kind: 'state-base', step_id: null, payload: stateBase });
  else if (checkpoint) entries.push({ kind: 'state', step_id: null, payload: {} });
  if (state === undefined && statePatch !== undefined) {
    entries.push({ kind: 'state-patch', step_id: null, payload: statePatch });
  }
  return entries;
}

/** Entry rows, in `seq` order, as entries. SQL NULL is an undefined payload, the text `null` a JSON null. */
function toEntries(rows: Row[]): WorkflowRunEntry[] {
  return rows.map((row): WorkflowRunEntry => {
    const seq = Number(row.seq);
    const stepId = row.step_id as string;
    const payload = row.payload === null ? undefined : JSON.parse(row.payload as string);
    switch (row.kind as WorkflowRunEntry['kind']) {
      case 'step':
        return {
          seq,
          kind: 'step',
          stepId,
          result: payload,
          ...(row.first_seq != null && { firstSeq: Number(row.first_seq) }),
        };
      case 'step-patch':
        return { seq, kind: 'step-patch', stepId, ops: payload };
      case 'state':
        return { seq, kind: 'state', state: payload };
      case 'state-patch':
        return { seq, kind: 'state-patch', ops: payload };
      case 'state-base':
        return { seq, kind: 'state-base', base: payload };
      case 'state-draft':
        return { seq, kind: 'state-draft', ...payload };
    }
  });
}

function toStateColumns(row: Row): StoredStateColumns {
  return {
    stateSeq: Number(row.stateSeq),
    statePatchCount: Number(row.statePatchCount),
    statePatchBytes: Number(row.statePatchBytes),
    stateBytes: row.stateBytes === null ? null : Number(row.stateBytes),
  };
}

function toStoredHeader(row: Row): StoredWorkflowRunHeader {
  return {
    header: JSON.parse(row.header as string),
    lastSeq: Number(row.lastSeq),
    startStateSeq: Number(row.startStateSeq),
    runToken: row.runToken as string,
    ...toStateColumns(row),
  };
}

function stepResults(rows: Row[]): Record<string, AnyStepResult> {
  return Object.fromEntries(latestStepResults(toEntries(rows))) as Record<string, AnyStepResult>;
}

/** Sets an own property, so a step id such as `__proto__` stays a key. */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** `given`, with the stored metadata it doesn't override, marked so the step isn't continued from again. */
function continuedResult(stored: { metadata?: Record<string, any> } | undefined, given: AnyStepResult): AnyStepResult {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/** The predecessor a start guard marks as continued, while it is still the occurrence the guard names. */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, AnyStepResult] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous || previous.stepId === stepId) return undefined;
  const stored = (Object.hasOwn(context, previous.stepId) ? context[previous.stepId] : undefined) as
    | AnyStepResult
    | undefined;
  if (stored?.status !== 'success' || stored.metadata?.startedBy !== previous.eventId) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

function refused<T>(value: T): TransactionPlan<T> {
  return { result: () => value };
}

/**
 * Transaction bodies for workflow runs of both storage versions. A v1 run is one snapshot row. A v2 run is a header
 * row and its entries, see `WorkflowRunEntry` in core.
 */
export class WorkflowRunTransactions {
  constructor(private readonly tables: { snapshots: string; runs: string; entries: string }) {}

  // Storage v1

  #readSnapshot({ workflowName, runId }: RunKey): Statement {
    return {
      sql: `SELECT snapshot FROM ${this.tables.snapshots} WHERE ${THIS_RUN}`,
      params: [workflowName, runId],
    };
  }

  /** Replaces a snapshot, guarded on the text it was computed from. */
  #replaceSnapshot<T>(run: RunKey, previous: string, snapshot: WorkflowRunState, result: T): TransactionPlan<T> {
    const key = [run.workflowName, run.runId];
    return {
      guards: [
        { sql: `(SELECT snapshot FROM ${this.tables.snapshots} WHERE ${THIS_RUN}) = ?`, params: [...key, previous] },
      ],
      statements: [
        {
          sql: `UPDATE ${this.tables.snapshots} SET snapshot = ?, updatedAt = ? WHERE ${THIS_RUN}`,
          params: [JSON.stringify(snapshot), new Date().toISOString(), ...key],
        },
      ],
      result: () => result,
    };
  }

  *updateSnapshotResults({
    stepId,
    result,
    requestContext,
    state,
    startGuard,
    completionGuard,
    ...run
  }: RunKey &
    StepGuards & {
      stepId: string;
      result: AnyStepResult;
      requestContext: Record<string, any>;
      state?: Record<string, any>;
    }): TransactionBody<Record<string, AnyStepResult>> {
    const [[stored], v2] = (yield* read(this.#readSnapshot(run), this.#readRev(run))) as [Row[], Row[]];
    if (!stored) {
      if (v2.length) throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${run.runId})`);
      assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
      return refused({});
    }
    const previous = stored.snapshot as string;
    const snapshot: WorkflowRunState = JSON.parse(previous);
    assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    if (completionGuard?.pruneOnly) {
      snapshot.context[stepId] = continuedResult(snapshot.context[stepId], result);
    } else {
      mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
    }
    const retired = retiredPreviousStep(snapshot.context, stepId, startGuard);
    if (retired) snapshot.context[retired[0]] = retired[1];
    return this.#replaceSnapshot(run, previous, snapshot, snapshot.context as Record<string, AnyStepResult>);
  }

  *updateSnapshotState(
    run: RunKey,
    { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
  ): TransactionBody<WorkflowRunState | undefined> {
    const [[stored]] = (yield* read(this.#readSnapshot(run))) as [Row[]];
    if (!stored) return refused(undefined);
    const previous = stored.snapshot as string;
    const snapshot: WorkflowRunState | null = JSON.parse(previous);
    if (!snapshot?.context) throw new Error(`Snapshot not found for runId ${run.runId}`);
    if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) return refused(undefined);
    const updated = { ...snapshot, ...patch } as WorkflowRunState;
    return this.#replaceSnapshot(run, previous, updated, updated);
  }

  // Storage v2: reads

  #readRev({ workflowName, runId }: RunKey): Statement {
    return { sql: `SELECT rev FROM ${this.tables.runs} WHERE ${THIS_RUN}`, params: [workflowName, runId] };
  }

  #readHeader({ workflowName, runId }: RunKey): Statement {
    return {
      sql: `SELECT ${HEADER_COLUMNS} FROM ${this.tables.runs} WHERE ${THIS_RUN}`,
      params: [workflowName, runId],
    };
  }

  /**
   * Each step's latest entry with the patches after it, and the entries that make up the latest state. With
   * `summary`, a successful step without patches is reduced in SQL, so its data is never sent.
   */
  #readLatestEntries({ workflowName, runId }: RunKey, { summary = false } = {}): Statement {
    const summarized = `x.kind = 'step' AND x.step_id <> 'input' AND x.payload ->> '$.status' = 'success'
      AND (x.patch_seq IS NULL OR x.patch_seq < x.seq)`;
    const payload = summary
      ? `CASE WHEN ${summarized} THEN (
          SELECT json_group_object(f.key, json(x.payload -> f.fullkey)) FROM json_each(x.payload) f
          WHERE f.key IN (SELECT value FROM json_each(?))
        ) ELSE x.payload END`
      : 'x.payload';
    return {
      sql: `SELECT x.seq, x.first_seq, x.kind, x.step_id, ${payload} AS payload
        FROM (
          SELECT e.seq, e.kind, e.step_id, e.payload,
            ROW_NUMBER() OVER (PARTITION BY e.kind, e.step_id ORDER BY e.seq DESC) AS rn,
            MIN(COALESCE(e.first_seq, e.seq)) OVER (PARTITION BY e.kind, e.step_id) AS first_seq,
            MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
            MAX(CASE WHEN e.kind = 'step-patch' THEN e.seq END) OVER (PARTITION BY e.step_id) AS patch_seq,
            MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
          FROM ${this.tables.entries} e WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind <> 'state-draft'
        ) x
        WHERE CASE x.kind
          WHEN 'step' THEN x.rn = 1
          WHEN 'step-patch' THEN x.seq > x.step_seq
          ELSE x.base_seq IS NULL OR x.seq >= x.base_seq
        END
        ORDER BY x.seq`,
      params: [...(summary ? [JSON.stringify(STEP_RESULT_SUMMARY_FIELDS)] : []), workflowName, runId],
    };
  }

  /** The latest entry of each given step up to `upToSeq`, and the step patches after it. */
  #readStepEntries({ workflowName, runId }: RunKey, stepIds: string[], upToSeq?: number): Statement {
    return {
      sql: `SELECT x.seq, x.first_seq, x.kind, x.step_id, x.payload
        FROM (
          SELECT e.seq, e.kind, e.step_id, e.payload,
            MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
            MIN(CASE WHEN e.kind = 'step' THEN COALESCE(e.first_seq, e.seq) END) OVER (PARTITION BY e.step_id) AS first_seq
          FROM ${this.tables.entries} e
          WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind IN ('step', 'step-patch')
            AND e.step_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR e.seq <= ?)
        ) x
        WHERE x.seq >= x.step_seq ORDER BY x.seq`,
      params: [workflowName, runId, JSON.stringify(stepIds), upToSeq ?? null, upToSeq ?? null],
    };
  }

  /** The entries a run's state as of `at` is rebuilt from. A draft can build on any earlier version, so it reads all. */
  #readStateEntries({ workflowName, runId }: RunKey, at?: StateVersion): Statement {
    return {
      sql: `SELECT x.seq, x.kind, x.step_id, x.payload
        FROM (
          SELECT e.seq, e.kind, e.step_id, e.payload,
            MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
          FROM ${this.tables.entries} e
          WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind NOT IN ('step', 'step-patch') AND (? IS NULL OR e.seq <= ?)
        ) x
        WHERE ? OR (x.kind <> 'state-draft' AND (x.base_seq IS NULL OR x.seq >= x.base_seq))
        ORDER BY x.seq`,
      params: [workflowName, runId, at?.seq ?? null, at?.seq ?? null, at?.draft ? 1 : 0],
    };
  }

  /** Holds while every run in `seen` is as it was read. One parameter, since a chain of bases has no fixed length. */
  #unchanged(seen: SeenRuns): SqlCondition {
    return {
      sql: `NOT EXISTS (SELECT 1 FROM json_each(?) s WHERE (
          SELECT r.rev FROM ${this.tables.runs} r
          WHERE r.workflow_name = s.value ->> '$[0]' AND r.run_id = s.value ->> '$[1]'
        ) IS NOT (s.value ->> '$[2]'))`,
      params: [JSON.stringify(seen)],
    };
  }

  /** A run's state as of `at` (latest without it), or null when the run isn't stored. */
  *#stateAt(
    run: RunKey,
    at: StateVersion | undefined,
    seen: SeenRuns,
  ): Generator<Statement[], Record<string, any> | null, Row[][]> {
    const [[stored], rows] = (yield* read(this.#readRev(run), this.#readStateEntries(run, at))) as [Row[], Row[]];
    seen.push([run.workflowName, run.runId, (stored?.rev as string) ?? null]);
    if (!stored) return null;
    const entries = toEntries(rows);
    return materializeState(entries, { at, base: yield* this.#stateBase(entries, at, seen) });
  }

  /** The other run's state that `entries` build on, `{}` when that run isn't stored, or undefined without one. */
  *#stateBase(
    entries: WorkflowRunEntry[],
    at: StateVersion | undefined,
    seen: SeenRuns,
  ): Generator<Statement[], Record<string, any> | undefined, Row[][]> {
    const base = stateBaseOf(entries, at);
    if (!base) return undefined;
    return (yield* this.#stateAt(base, base, seen)) ?? {};
  }

  *loadHeader(run: RunKey): TransactionBody<StoredWorkflowRunHeader | null> {
    const [[row]] = (yield* read(this.#readHeader(run))) as [Row[]];
    if (!row) return refused(null);
    return refused({ ...toStoredHeader(row), ...(row.resourceId != null && { resourceId: String(row.resourceId) }) });
  }

  *loadRun(run: RunKey, { summary }: { summary: boolean }): TransactionBody<StoredWorkflowRun | null> {
    const [[row], rows] = (yield* read(this.#readHeader(run), this.#readLatestEntries(run, { summary }))) as [
      Row[],
      Row[],
    ];
    if (!row) return refused(null);
    const seen: SeenRuns = [[run.workflowName, run.runId, row.rev as string]];
    const entries = toEntries(rows);
    const steps: StoredWorkflowRun['steps'] = {};
    const summarizedStepIds: string[] = [];
    for (const [stepId, result] of latestStepResults(entries) as Map<string, StoredWorkflowRun['steps'][string]>) {
      const summarize = summary && stepId !== 'input' && result?.status === 'success';
      setOwn(steps, stepId, summarize ? summarizeStepResult(result) : result);
      if (summarize) summarizedStepIds.push(stepId);
    }
    const state = materializeState(entries, { base: yield* this.#stateBase(entries, undefined, seen) });
    return {
      guards: [this.#unchanged(seen)],
      result: () => ({ ...toStoredHeader(row), state, steps, summarizedStepIds }),
    };
  }

  /** Runs as v1 snapshots, null for each one that isn't stored. */
  *loadSnapshots(runs: RunKey[]): TransactionBody<(WorkflowRunState | null)[]> {
    const results = yield* read(...runs.flatMap(run => [this.#readHeader(run), this.#readLatestEntries(run)]));
    const seen: SeenRuns = [];
    const snapshots: (WorkflowRunState | null)[] = [];
    for (const [i, run] of runs.entries()) {
      const row = results[i * 2]![0];
      seen.push([run.workflowName, run.runId, (row?.rev as string) ?? null]);
      if (!row) {
        snapshots.push(null);
        continue;
      }
      const entries = toEntries(results[i * 2 + 1]!);
      const base = yield* this.#stateBase(entries, undefined, seen);
      snapshots.push(materializeWorkflowRun(JSON.parse(row.header as string), entries, base));
    }
    return { guards: [this.#unchanged(seen)], result: () => snapshots };
  }

  *loadSteps({
    stepIds,
    upToSeq,
    expectedLastSeq,
    expectedRunToken,
    ...run
  }: RunKey & {
    stepIds: string[];
    upToSeq?: number;
    expectedLastSeq?: number;
    expectedRunToken?: string;
  }): TransactionBody<Record<string, AnyStepResult> | null> {
    const [[row], rows] = (yield* read(
      {
        sql: `SELECT lastSeq, runToken FROM ${this.tables.runs} WHERE ${THIS_RUN}`,
        params: [run.workflowName, run.runId],
      },
      this.#readStepEntries(run, stepIds, upToSeq),
    )) as [Row[], Row[]];
    if (!row) return refused(null);
    if (expectedLastSeq !== undefined && Number(row.lastSeq) !== expectedLastSeq) return refused(null);
    if (expectedRunToken !== undefined && row.runToken !== expectedRunToken) return refused(null);
    return refused(stepResults(rows));
  }

  *loadStep(
    run: RunKey,
    stepId: string,
  ): TransactionBody<(StoredWorkflowRunHeader & { steps: Record<string, AnyStepResult> }) | null> {
    const [[row], rows] = (yield* read(this.#readHeader(run), this.#readStepEntries(run, [stepId]))) as [Row[], Row[]];
    if (!row) return refused(null);
    return refused({
      ...toStoredHeader(row),
      ...(row.resourceId != null && { resourceId: String(row.resourceId) }),
      steps: stepResults(rows),
    });
  }

  *loadState(run: RunKey, seq?: number, keys?: string[]): TransactionBody<Record<string, any> | null> {
    const seen: SeenRuns = [];
    const state = yield* this.#stateAt(run, seq === undefined ? undefined : { seq }, seen);
    return { guards: [this.#unchanged(seen)], result: () => state && pickStateKeys(state, keys) };
  }

  // Storage v2: writes

  /**
   * Upserts the header and adds `entryCount` to `lastSeq`, for `#insertEntries` to number the entries up to. A
   * checkpoint's state entries come last, so its `startStateSeq` is the new `lastSeq`.
   */
  #upsertHeader(
    run: Pick<CheckpointArgs, 'workflowName' | 'runId' | 'resourceId' | 'threadId' | 'header'>,
    entryCount: number,
    startStateSeq: number | 'last' | undefined,
  ): Statement {
    const { runs } = this.tables;
    const now = new Date().toISOString();
    const last = startStateSeq === 'last';
    return {
      sql: `INSERT INTO ${runs} (workflow_name, run_id, resourceId, threadId, status, header, lastSeq, startStateSeq,
          stateShared, ${STATE_COLUMNS}, runToken, createdAt, updatedAt, rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, ?, ?, ?)
        ON CONFLICT(workflow_name, run_id) DO UPDATE SET
          resourceId = COALESCE(excluded.resourceId, ${runs}.resourceId), threadId = excluded.threadId,
          status = excluded.status, header = excluded.header, lastSeq = ${runs}.lastSeq + excluded.lastSeq,
          startStateSeq = ${last ? `${runs}.lastSeq + excluded.lastSeq` : `COALESCE(?, ${runs}.startStateSeq)`},
          updatedAt = excluded.updatedAt, rev = excluded.rev
        RETURNING lastSeq, runToken`,
      params: [
        run.workflowName,
        run.runId,
        run.resourceId ?? null,
        run.threadId ?? null,
        run.header.status,
        JSON.stringify(run.header),
        entryCount,
        last ? entryCount : (startStateSeq ?? 0),
        crypto.randomUUID(),
        now,
        now,
        crypto.randomUUID(),
        ...(last ? [] : [startStateSeq ?? null]),
      ],
    };
  }

  /** Applies a write's state entries to the run's state columns, once its header has the new `lastSeq`. */
  #updateStateColumns({ workflowName, runId }: RunKey, write: StateColumnsWrite | undefined): Statement[] {
    if (!write) return [];
    const { patchCount, patchBytes, stateBytes } = write;
    const set = write.reset
      ? {
          sql: 'statePatchCount = ?, statePatchBytes = ?, stateBytes = ?',
          params: [patchCount, patchBytes, stateBytes],
        }
      : {
          sql: 'statePatchCount = statePatchCount + ?, statePatchBytes = statePatchBytes + ?',
          params: [patchCount, patchBytes],
        };
    return [
      {
        sql: `UPDATE ${this.tables.runs} SET stateSeq = lastSeq, ${set.sql} WHERE ${THIS_RUN}`,
        params: [...set.params, workflowName, runId],
      },
    ];
  }

  /**
   * Inserts entries, numbered up to the header's `lastSeq`, which already counts them. A step entry's `first_seq` is
   * where the step's earlier entries, which `#deleteReplacedSteps` then deletes, were first written.
   */
  #insertEntries({ workflowName, runId }: RunKey, entries: EntryInput[]): Statement[] {
    const { entries: table, runs } = this.tables;
    const statements: Statement[] = [];
    let chunk: string[] = [];
    let chars = 0;
    let start = 0;
    const flush = () => {
      if (!chunk.length) return;
      statements.push({
        sql: `INSERT INTO ${table} (workflow_name, run_id, seq, kind, step_id, payload, first_seq)
          SELECT r.workflow_name, r.run_id, r.lastSeq - ? + j.key + 1, j.value ->> '$.kind', j.value ->> '$.step_id',
            j.value -> '$.payload',
            CASE WHEN j.value ->> '$.kind' = 'step' THEN (
              SELECT MIN(COALESCE(o.first_seq, o.seq)) FROM ${table} o
              WHERE o.workflow_name = r.workflow_name AND o.run_id = r.run_id AND o.kind = 'step'
                AND o.step_id = j.value ->> '$.step_id'
            ) END
          FROM ${runs} r, json_each(?) j WHERE r.workflow_name = ? AND r.run_id = ?`,
        params: [entries.length - start, `[${chunk.join(',')}]`, workflowName, runId],
      });
      start += chunk.length;
      chunk = [];
      chars = 0;
    };
    for (const entry of entries) {
      const json = JSON.stringify(entry);
      if (chars + json.length > ENTRIES_PER_INSERT_CHARS) flush();
      chunk.push(json);
      chars += json.length;
    }
    flush();
    return statements;
  }

  /** Deletes what the step entries among the just inserted `entries` replace. */
  #deleteReplacedSteps({ workflowName, runId }: RunKey, entries: EntryInput[]): Statement[] {
    const stepIds = entries.filter(entry => entry.kind === 'step').map(entry => entry.step_id);
    if (!stepIds.length) return [];
    return [
      {
        sql: `DELETE FROM ${this.tables.entries}
          WHERE ${THIS_RUN} AND kind IN ('step', 'step-patch') AND step_id IN (SELECT value FROM json_each(?))
            AND seq <= (SELECT lastSeq FROM ${this.tables.runs} WHERE ${THIS_RUN}) - ?`,
        params: [workflowName, runId, JSON.stringify(stepIds), workflowName, runId, entries.length],
      },
    ];
  }

  *checkpoint({
    steps,
    state,
    stateBase,
    statePatch,
    expectedStatus,
    expectedLastTriggerEventId,
    requireStoredRun,
    expectedRunToken,
    ...run
  }: CheckpointArgs): TransactionBody<{ lastSeq: number; runToken: string } | null> {
    const { runs, entries: table } = this.tables;
    const key = [run.workflowName, run.runId];
    const base = state === undefined ? stateBase : undefined;
    const seen: SeenRuns = [];
    if (
      base ||
      requireStoredRun ||
      expectedStatus !== undefined ||
      expectedLastTriggerEventId !== undefined ||
      expectedRunToken !== undefined
    ) {
      const [[stored], baseRows] = (yield* read(
        {
          sql: `SELECT rev, status, runToken, json_extract(header, '$.appliedTriggerEventIds[#-1]') AS lastTriggerEventId
            FROM ${runs} WHERE ${THIS_RUN}`,
          params: key,
        },
        ...(base ? [this.#readBaseVersion(base)] : []),
      )) as [Row[], Row[] | undefined];
      if (!stored && requireStoredRun) return refused(null);
      if (stored) {
        if (expectedRunToken !== undefined && stored.runToken !== expectedRunToken) return refused(null);
        if (!matchesExpectedWorkflowStatus(stored.status as WorkflowRunStatus, expectedStatus)) return refused(null);
        if (
          expectedLastTriggerEventId !== undefined &&
          (stored.lastTriggerEventId ?? null) !== expectedLastTriggerEventId
        ) {
          return refused(null);
        }
      }
      seen.push([run.workflowName, run.runId, (stored?.rev as string) ?? null]);
      if (base) {
        const rev = baseRows?.[0]?.rev as string | undefined;
        if (!rev) {
          throw new Error(
            `Workflow run ${run.workflowName}/${run.runId} builds on state version ${base.seq} of ${base.workflowName}/${base.runId}, which is not stored`,
          );
        }
        seen.push([base.workflowName, base.runId, rev]);
      }
    }

    const entries = journalEntries(steps, { state, stateBase, statePatch }, true);
    const statements: Statement[] = [];
    if (base) {
      // The new `rev` tells a delete or cleanup of the base that another run builds on it now.
      statements.push({
        sql: `UPDATE ${runs} SET stateShared = 1, rev = ? WHERE ${THIS_RUN}`,
        params: [crypto.randomUUID(), base.workflowName, base.runId],
      });
    }
    const upsert = statements.push(this.#upsertHeader(run, entries.length, 'last')) - 1;
    statements.push(
      ...this.#updateStateColumns(run, stateColumnsWrite({ state, stateBase, statePatch }, true)),
      {
        // Runs built on an earlier version of this run's state still read it.
        sql: `DELETE FROM ${table} WHERE ${THIS_RUN}
          AND (kind IN ('step', 'step-patch') OR NOT (SELECT stateShared FROM ${runs} WHERE ${THIS_RUN}))`,
        params: [...key, ...key],
      },
      ...this.#insertEntries(run, entries),
    );
    return {
      guards: seen.length ? [this.#unchanged(seen)] : [],
      statements,
      result: rows => {
        const header = rows[upsert]![0]!;
        return { lastSeq: Number(header.lastSeq), runToken: header.runToken as string };
      },
    };
  }

  /**
   * The base run's `rev`, without a row when it doesn't hold the version. A run can only build on a version up to the
   * base's `lastSeq`, so bases never form a loop.
   */
  #readBaseVersion({ workflowName, runId, seq, draft }: StateRef): Statement {
    return {
      sql: `SELECT r.rev FROM ${this.tables.runs} r WHERE r.workflow_name = ? AND r.run_id = ? AND r.lastSeq >= ?
        AND EXISTS (
          SELECT 1 FROM ${this.tables.entries} e WHERE e.workflow_name = r.workflow_name AND e.run_id = r.run_id
            AND ${draft ? `e.kind = 'state-draft' AND e.seq = ?` : `e.kind IN ('state', 'state-base') AND e.seq <= ?`}
        )`,
      params: [workflowName, runId, seq, seq],
    };
  }

  append(args: AppendArgs): TransactionBody<AppendedRun | null> {
    const guarded = !!(args.startGuard || args.completionGuard);
    if (guarded && args.header) throw new Error('Step guards apply to header-less appends');
    if (args.headerPatch && args.header) throw new Error('A header patch applies to header-less appends');
    if (args.header) return this.#appendWithHeader(args, args.header);
    return guarded ? this.#appendGuarded(args) : this.#appendUnguarded(args);
  }

  *#appendWithHeader(args: AppendArgs, header: WorkflowRunHeader): TransactionBody<AppendedRun | null> {
    const { workflowName, runId, steps, stepPatches, state, statePatch, startStateSeq, expectedStatus } = args;
    const run = { workflowName, runId, resourceId: args.resourceId, threadId: args.threadId, header };
    const seen: SeenRuns = [];
    if (expectedStatus !== undefined) {
      const [[stored]] = (yield* read({
        sql: `SELECT rev, status FROM ${this.tables.runs} WHERE ${THIS_RUN}`,
        params: [workflowName, runId],
      })) as [Row[]];
      if (stored && !matchesExpectedWorkflowStatus(stored.status as WorkflowRunStatus, expectedStatus)) {
        return refused(null);
      }
      seen.push([workflowName, runId, (stored?.rev as string) ?? null]);
    }
    const entries = journalEntries(steps, { state, statePatch }, false, stepPatches);
    return this.#appendPlan(run, {
      seen,
      entries,
      bump: this.#upsertHeader(run, entries.length, startStateSeq),
      write: stateColumnsWrite({ state, statePatch }, false),
    });
  }

  *#appendUnguarded(args: AppendArgs): TransactionBody<AppendedRun | null> {
    const { workflowName, runId, steps, stepPatches, state, statePatch } = args;
    const seen: SeenRuns = [];
    let stored: Row | undefined;
    // Without anything to compare or merge, the append reads nothing: on a run that isn't stored it changes no row.
    if (args.requestContext !== undefined || args.headerPatch || args.expectedStatus !== undefined) {
      [[stored]] = (yield* read(this.#readHeader(args))) as [Row[]];
      if (!stored) return refused(null);
      const status = (JSON.parse(stored.header as string) as WorkflowRunHeader).status;
      if (!matchesExpectedWorkflowStatus(status, args.expectedStatus)) return refused(null);
      seen.push([workflowName, runId, stored.rev as string]);
    }
    return this.#appendToStored(args, stored, {
      seen,
      entries: journalEntries(steps, { state, statePatch }, false, stepPatches),
      write: stateColumnsWrite({ state, statePatch }, false),
      requestContext: args.requestContext,
    });
  }

  /** A guarded append that marks the step `continued` names, with the result it has in the store. */
  appendContinuing({ continued, ...args }: ContinuingAppendArgs): TransactionBody<AppendedRun | null> {
    return this.#appendGuarded(args, continued);
  }

  /** An append of one step, checked by its step guards as `updateSnapshotResults` checks a v1 snapshot. */
  *#appendGuarded(
    args: AppendArgs,
    continued?: ContinuingAppendArgs['continued'],
  ): TransactionBody<AppendedRun | null> {
    const { workflowName, runId, steps, stepPatches, startGuard, completionGuard } = args;
    // A prune by name writes no step of its own: it guards the step it marks.
    const prunedByName = completionGuard && continued?.stepId;
    const [stepId, ...others] = prunedByName ? [prunedByName] : Object.keys(steps);
    if (!stepId || others.length) throw new Error('A guarded append writes exactly one step');
    const previous = startGuard && (continued ?? startGuard.previousStep)?.stepId;
    const [[stored], rows] = (yield* read(
      this.#readHeader(args),
      this.#readStepEntries(args, previous === undefined ? [stepId] : [stepId, previous]),
    )) as [Row[], Row[]];
    const seen: SeenRuns = [[workflowName, runId, (stored?.rev as string) ?? null]];
    // Only the steps the guards look at.
    const snapshot = stored && materializeWorkflowRun(JSON.parse(stored.header as string), toEntries(rows));
    if (snapshot && !matchesExpectedWorkflowStatus(snapshot.status, args.expectedStatus)) return refused(null);
    try {
      assertWorkflowStepGuard({ snapshot: snapshot ?? null, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!isWorkflowStepConflictError(error) || error.reason !== 'completed') throw error;
      // Core recovers the delivery from the whole run.
      const loaded = yield* this.loadSnapshots([args]);
      return {
        guards: [this.#unchanged(seen), ...(loaded.guards ?? [])],
        result: () => {
          const [full] = loaded.result([]);
          throw new WorkflowStepConflictError('completed', error.storedResult, full!.requestContext, full!);
        },
      };
    }
    if (!snapshot) return refused(null);

    const pruneOnly = completionGuard?.pruneOnly;
    const written: Record<string, AnyStepResult> = {};
    const storedResult = (id: string) =>
      (Object.hasOwn(snapshot.context, id) ? snapshot.context[id] : undefined) as AnyStepResult | undefined;
    const result = prunedByName ? storedResult(stepId)! : steps[stepId]!;
    setOwn(written, stepId, pruneOnly ? continuedResult(storedResult(stepId), result) : result);
    const continuedStored = startGuard && continued?.eventId !== undefined && storedResult(continued.stepId);
    const retired = retiredPreviousStep(
      snapshot.context,
      stepId,
      continuedStored
        ? {
            ...startGuard,
            previousStep: { stepId: continued.stepId, eventId: continued.eventId!, result: continuedStored },
          }
        : startGuard,
    );
    if (retired) setOwn(written, retired[0], retired[1]);
    // A prune only marks the step: state and request context stay as stored.
    const stateWrite = pruneOnly ? {} : { state: args.state, statePatch: args.statePatch };
    return this.#appendToStored(args, stored, {
      seen,
      entries: journalEntries(written, stateWrite, false, stepPatches),
      write: stateColumnsWrite(stateWrite, false),
      requestContext: pruneOnly ? undefined : args.requestContext,
    });
  }

  *merge({
    stepId,
    result,
    requestContext,
    statePatch,
    ...run
  }: MergeArgs): TransactionBody<{ appended: AppendedRun; result: AnyStepResult } | null> {
    const [[stored], rows] = (yield* read(this.#readHeader(run), this.#readStepEntries(run, [stepId]))) as [
      Row[],
      Row[],
    ];
    if (!stored) return refused(null);
    const merged = mergeStepResult(
      latestStepResults(toEntries(rows)).get(stepId) as AnyStepResult | undefined,
      result,
    ) as AnyStepResult;
    const steps: Record<string, AnyStepResult> = {};
    setOwn(steps, stepId, merged);
    const plan = this.#appendToStored(run, stored, {
      seen: [[run.workflowName, run.runId, stored.rev as string]],
      entries: journalEntries(steps, { statePatch }, false),
      write: stateColumnsWrite({ statePatch }, false),
      requestContext,
    });
    return {
      ...plan,
      result: rows => {
        const appended = plan.result(rows);
        return appended && { appended, result: merged };
      },
    };
  }

  /** An append that keeps the stored header, apart from `requestContext` and `headerPatch`. */
  #appendToStored(
    run: RunKey & Pick<AppendArgs, 'startStateSeq' | 'headerPatch'>,
    stored: Row | undefined,
    append: {
      seen: SeenRuns;
      entries: EntryInput[];
      write: StateColumnsWrite | undefined;
      requestContext?: Record<string, any>;
    },
  ): TransactionPlan<AppendedRun | null> {
    const { requestContext, entries } = append;
    const set: string[] = [];
    const params: SqlParam[] = [];
    let patched: AppendedRun['patched'];
    if (stored && (requestContext !== undefined || run.headerPatch)) {
      let header: WorkflowRunHeader = JSON.parse(stored.header as string);
      let headerApplied = false;
      if (requestContext !== undefined) {
        header = { ...header, requestContext: { ...header.requestContext, ...requestContext } };
      }
      if (run.headerPatch) {
        const { expectedStatus, ...patch } = run.headerPatch;
        headerApplied = matchesExpectedWorkflowStatus(header.status, expectedStatus);
        if (headerApplied) header = { ...header, ...patch };
      }
      const json = JSON.stringify(header);
      set.push('header = ?', 'status = ?');
      params.push(json, header.status);
      // Parsed back, so it is the header as stored, without what JSON drops.
      if (run.headerPatch) patched = { headerApplied, header: JSON.parse(json) };
    }
    return this.#appendPlan(run, {
      ...append,
      patched,
      bump: {
        sql: `UPDATE ${this.tables.runs} SET lastSeq = lastSeq + ?, startStateSeq = COALESCE(?, startStateSeq),
          ${[...set, 'updatedAt = ?', 'rev = ?'].join(', ')} WHERE ${THIS_RUN}`,
        params: [
          entries.length,
          run.startStateSeq ?? null,
          ...params,
          new Date().toISOString(),
          crypto.randomUUID(),
          run.workflowName,
          run.runId,
        ],
      },
    });
  }

  #appendPlan(
    run: RunKey,
    {
      seen,
      entries,
      bump,
      write,
      patched,
    }: {
      seen: SeenRuns;
      entries: EntryInput[];
      /** Adds the number of entries to `lastSeq`. */
      bump: Statement;
      write: StateColumnsWrite | undefined;
      patched?: AppendedRun['patched'];
    },
  ): TransactionPlan<AppendedRun | null> {
    return {
      guards: seen.length ? [this.#unchanged(seen)] : [],
      statements: [
        bump,
        ...this.#updateStateColumns(run, write),
        ...this.#insertEntries(run, entries),
        ...this.#deleteReplacedSteps(run, entries),
        {
          sql: `SELECT lastSeq, runToken, ${STATE_COLUMNS} FROM ${this.tables.runs} WHERE ${THIS_RUN}`,
          params: [run.workflowName, run.runId],
        },
      ],
      result: rows => {
        const row = rows.at(-1)![0];
        if (!row) return null;
        return {
          lastSeq: Number(row.lastSeq),
          runToken: row.runToken as string,
          columns: toStateColumns(row),
          ...(patched && { patched }),
        };
      },
    };
  }

  *updateHeader(
    run: RunKey,
    { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
  ): TransactionBody<StoredWorkflowRunHeader | undefined> {
    const [[row]] = (yield* read(this.#readHeader(run))) as [Row[]];
    if (!row) return refused(undefined);
    const stored = toStoredHeader(row);
    if (!matchesExpectedWorkflowStatus(stored.header.status, expectedStatus)) return refused(undefined);
    const header = { ...stored.header, ...patch } as WorkflowRunHeader;
    return {
      guards: [this.#unchanged([[run.workflowName, run.runId, row.rev as string]])],
      statements: [
        {
          sql: `UPDATE ${this.tables.runs} SET header = ?, status = ?, updatedAt = ?, rev = ? WHERE ${THIS_RUN}`,
          params: [
            JSON.stringify(header),
            header.status,
            new Date().toISOString(),
            crypto.randomUUID(),
            run.workflowName,
            run.runId,
          ],
        },
      ],
      result: () => ({ ...stored, header }),
    };
  }

  // eslint-disable-next-line require-yield -- reads nothing
  *appendDraft(args: DraftArgs): TransactionBody<{ seq: number }> {
    const { workflowName, runId } = args;
    const { runs } = this.tables;
    const payload =
      'state' in args
        ? { state: args.state }
        : { on: args.on.draft ? { seq: args.on.seq, draft: true } : { seq: args.on.seq }, ops: args.ops };
    return {
      statements: [
        {
          sql: `UPDATE ${runs} SET lastSeq = lastSeq + 1, stateShared = 1, rev = ? WHERE ${THIS_RUN} RETURNING lastSeq`,
          params: [crypto.randomUUID(), workflowName, runId],
        },
        ...this.#insertEntries(args, [{ kind: 'state-draft', step_id: null, payload }]),
      ],
      result: ([updated]) => {
        const row = updated![0];
        if (!row) throw new Error(`Storage v2 run ${workflowName}/${runId} is not stored`);
        return { seq: Number(row.lastSeq) };
      },
    };
  }

  /** Stores `state`, the run's state as of `stateSeq`, as a full state, unless the state was written to since. */
  *writeStateCheckpoint(run: RunKey, stateSeq: number, state: Record<string, any>): TransactionBody<void> {
    const key = [run.workflowName, run.runId];
    const [[row]] = (yield* read({
      sql: `SELECT rev, stateSeq FROM ${this.tables.runs} WHERE ${THIS_RUN}`,
      params: key,
    })) as [Row[]];
    if (!row || Number(row.stateSeq) !== stateSeq) return refused(undefined);
    return {
      guards: [this.#unchanged([[run.workflowName, run.runId, row.rev as string]])],
      statements: [
        {
          sql: `UPDATE ${this.tables.runs} SET lastSeq = lastSeq + 1, rev = ? WHERE ${THIS_RUN}`,
          params: [crypto.randomUUID(), ...key],
        },
        ...this.#updateStateColumns(run, stateColumnsWrite({ state }, false)),
        ...this.#insertEntries(run, [{ kind: 'state', step_id: null, payload: state }]),
      ],
      result: () => undefined,
    };
  }

  #readStateChildren({ workflowName, runId }: RunKey): Statement {
    return {
      sql: `SELECT workflow_name, run_id, seq, payload FROM ${this.tables.entries}
        WHERE kind = 'state-base' AND ${BASE_WORKFLOW} = ? AND ${BASE_RUN} = ?`,
      params: [workflowName, runId],
    };
  }

  *dropUnusedState({
    expectedLastSeq,
    expectedRunToken,
    protectDraftSeqs = [],
    ...run
  }: CleanupArgs): TransactionBody<void> {
    const key = [run.workflowName, run.runId];
    const [[row], entries, children] = (yield* read(
      { sql: `SELECT rev, lastSeq, runToken, startStateSeq FROM ${this.tables.runs} WHERE ${THIS_RUN}`, params: key },
      {
        sql: `SELECT seq, kind, payload -> '$.on' AS draftOn FROM ${this.tables.entries}
          WHERE ${THIS_RUN} AND kind NOT IN ('step', 'step-patch') ORDER BY seq`,
        params: key,
      },
      this.#readStateChildren(run),
    )) as [Row[], Row[], Row[]];
    if (!row || Number(row.lastSeq) !== expectedLastSeq) return refused(undefined);
    if (expectedRunToken !== undefined && row.runToken !== expectedRunToken) return refused(undefined);
    const unused = unusedStateEntries(
      entries.map(entry => ({
        seq: Number(entry.seq),
        kind: entry.kind as WorkflowRunEntry['kind'],
        on: entry.draftOn == null ? undefined : (JSON.parse(entry.draftOn as string) as StateVersion),
      })),
      Number(row.startStateSeq),
      [
        ...children.map(child => JSON.parse(child.payload as string) as StateRef),
        // Counted as referenced: the nested run it was handed to may not have written its link yet.
        ...protectDraftSeqs.map(seq => ({ seq, draft: true as const })),
      ],
    );
    if (!unused.length) return refused(undefined);
    return {
      guards: [this.#unchanged([[run.workflowName, run.runId, row.rev as string]])],
      statements: [
        {
          sql: `DELETE FROM ${this.tables.entries} WHERE ${THIS_RUN} AND seq IN (SELECT value FROM json_each(?))`,
          params: [...key, JSON.stringify(unused)],
        },
        // Tells a run about to build on one of these versions to look again.
        {
          sql: `UPDATE ${this.tables.runs} SET rev = ? WHERE ${THIS_RUN}`,
          params: [crypto.randomUUID(), ...key],
        },
      ],
      result: () => undefined,
    };
  }

  /** Deletes the run from the store `storageVersion` names, or from both. */
  *deleteRun({
    storageVersion,
    expectedStatus,
    expectedGuardedOnlySnapshotId,
    ...run
  }: DeleteArgs): TransactionBody<void> {
    const { snapshots, runs, entries } = this.tables;
    const key = [run.workflowName, run.runId];
    const guarded = expectedStatus !== undefined || expectedGuardedOnlySnapshotId !== undefined;
    const matches = (row: Row) =>
      matchesExpectedWorkflowStatus(row.status as WorkflowRunStatus, expectedStatus) &&
      (expectedGuardedOnlySnapshotId === undefined || row.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
    const v1Fields = `CASE WHEN json_valid(snapshot) THEN json_extract(snapshot, '$.status', '$.guardedOnlySnapshotId') END`;
    const [[v1], [v2], children] = (yield* read(
      { sql: `SELECT ${v1Fields} AS fields FROM ${snapshots} WHERE ${THIS_RUN}`, params: key },
      {
        sql: `SELECT rev, status, json_extract(header, '$.guardedOnlySnapshotId') AS guardedOnlySnapshotId
          FROM ${runs} WHERE ${THIS_RUN}`,
        params: key,
      },
      this.#readStateChildren(run),
    )) as [Row[], Row[], Row[]];

    const guards: SqlCondition[] = [];
    const statements: Statement[] = [];
    if (storageVersion !== 2) {
      if (guarded && v1) {
        const [status, guardedOnlySnapshotId] = JSON.parse((v1.fields as string) ?? '[]') as unknown[];
        if (!matches({ status, guardedOnlySnapshotId })) return refused(undefined);
      }
      if (guarded) {
        guards.push({
          sql: `(SELECT ${v1Fields} FROM ${snapshots} WHERE ${THIS_RUN}) IS ?`,
          params: [...key, (v1?.fields as string) ?? null],
        });
      }
      statements.push({ sql: `DELETE FROM ${snapshots} WHERE ${THIS_RUN}`, params: key });
    }
    if (storageVersion !== 1) {
      if (guarded && v2 && !matches(v2)) return refused(undefined);
      const seen: SeenRuns = [[run.workflowName, run.runId, (v2?.rev as string) ?? null]];
      statements.push(
        ...(yield* this.#detachStateChildren(run, children, seen)),
        { sql: `DELETE FROM ${entries} WHERE ${THIS_RUN}`, params: key },
        { sql: `DELETE FROM ${runs} WHERE ${THIS_RUN}`, params: key },
      );
      guards.push(this.#unchanged(seen));
    }
    return { guards, statements, result: () => undefined };
  }

  /** Stores the full state in place of each entry that builds on `run`, so those runs outlive it. */
  *#detachStateChildren(run: RunKey, children: Row[], seen: SeenRuns): Generator<Statement[], Statement[], Row[][]> {
    const versions = new Map<string, { ref: StateRef; entries: SqlParam[][] }>();
    for (const child of children) {
      const ref: StateRef = JSON.parse(child.payload as string);
      const version = `${ref.seq}:${ref.draft === true}`;
      const group = versions.get(version) ?? { ref, entries: [] };
      group.entries.push([child.workflow_name as string, child.run_id as string, Number(child.seq)]);
      versions.set(version, group);
    }
    const statements: Statement[] = [];
    for (const { ref, entries } of versions.values()) {
      const state = (yield* this.#stateAt(run, ref, seen)) ?? {};
      const named = JSON.stringify(entries);
      statements.push(
        {
          // Still an entry that builds on this run: its own run may have been deleted and its id used again.
          sql: `UPDATE ${this.tables.entries} SET kind = 'state', payload = ?
            WHERE kind = 'state-base' AND ${BASE_WORKFLOW} = ? AND ${BASE_RUN} = ? AND (workflow_name, run_id, seq) IN
              (SELECT value ->> '$[0]', value ->> '$[1]', value ->> '$[2]' FROM json_each(?))`,
          params: [JSON.stringify(state), run.workflowName, run.runId, named],
        },
        {
          sql: `UPDATE ${this.tables.runs} SET rev = ? WHERE (workflow_name, run_id) IN
            (SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?))`,
          params: [crypto.randomUUID(), named],
        },
      );
    }
    return statements;
  }
}
