import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type {
  WorkflowRun,
  WorkflowRuns,
  StorageListWorkflowRunsInput,
  UpdateWorkflowStateOptions,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  TableRetentionPolicy,
  TABLE_NAMES,
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  StoredStateColumns,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  StateColumnsWrite,
  StatePatchOp,
  StateRef,
  StateVersion,
  WorkflowRunAppendHeader,
  WorkflowRunContinuingAppend,
  WorkflowRunEntry,
  WorkflowRunHeader,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import {
  assertWorkflowStepGuard,
  createStorageErrorId,
  isRunFenceConflictError,
  isWorkflowStepConflictError,
  materializeState,
  latestStepResults,
  materializeWorkflowRun,
  mergeStepResult,
  mergeWorkflowStepResult,
  normalizePerPage,
  pickStateKeys,
  resolveRunFence,
  RUN_FENCING_TABLE_SCHEMAS,
  stateBaseOf,
  stateColumnsWrite,
  STEP_RESULT_SUMMARY_FIELDS,
  summarizeStepResult,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_SCHEMAS,
  matchesExpectedWorkflowStatus,
  unusedStateEntries,
  WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS,
  WorkflowStepConflictError,
  WorkflowsStorage,
} from '@mastra/core/storage';
import type { WorkflowRunState, WorkflowRunStatus, StepResult } from '@mastra/core/workflows';
import { readsAreGated } from '../../../shared/single-connection-client';
import { LibSQLDB, resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type {
  SqliteClient as Client,
  SqliteInValue as InValue,
  SqliteResultSet,
  SqliteStatement,
  SqliteTransaction,
  SqliteValue,
} from '../../db/client';
import {
  assertRunFence,
  DB_NOW_MS,
  gateOnRunFence,
  inWriteTransaction,
  runFenceArgs,
  runFenceCondition,
  runFencedBatch,
  serializeFenced,
  withRunFence,
} from '../../db/run-fencing';
import type { RunFenceCheck } from '../../db/run-fencing';
import { ensureIndexes } from '../../db/setup';
import { createExecuteWriteOperationWithRetry, safeStringify } from '../../db/utils';
import { withClientWriteLock } from '../../db/write-lock';
import { runPrune, resolveTargets } from '../../retention';

/** Bounds the compare-and-swap retries of a snapshot or header update that keeps losing to concurrent writes. */
const MAX_SNAPSHOT_WRITE_ATTEMPTS = 50;

const RUN_OWNER_COLUMNS = `generation, ownerId, leaseExpiresAt, updatedAt, ${DB_NOW_MS} AS nowMs`;

/** Run ids per query in `getRunOwnerships`, under the bound-variable limit of older SQLite builds (999). */
const RUN_OWNERSHIP_BATCH_SIZE = 500;

/** A storage v2 entry as written: one element of the JSON array the write statements unpack. */
interface EntryInput {
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: unknown;
  /** A `step` entry without a payload: `insertEntries` copies the step's stored one, marked continued. */
  continued?: true;
}

/** A storage v2 entry as read back by `entriesSql`, `stateEntriesSql` or `loadWorkflowRunSteps`. */
interface EntryRow {
  seq: number;
  /** A step entry's `firstSeq` (see `latestStepResults`); null for other entries. */
  first_seq?: number | null;
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: unknown;
  /** 1 when the payload was undefined when written (SQL NULL), as opposed to JSON null. */
  absent: number;
  /** 1 when read in summary mode and `payload` is the step's summary. */
  summarized?: number | null;
}

/** The header row fields of a storage v2 write. */
interface RunWrite {
  workflowName: string;
  runId: string;
  resourceId?: string;
  threadId?: string;
  header: WorkflowRunHeader;
}

/** The state fields of a storage v2 write. */
interface StateWrite {
  state?: Record<string, any>;
  stateBase?: StateRef;
  statePatch?: StatePatchOp[];
}

/**
 * The entries a storage v2 write adds: one per step, in order, then one per step patch, then the
 * state or state base (a checkpoint with neither starts the state over at `{}`), then the state
 * patch unless a full state was given.
 */
function journalEntries(
  steps: Record<string, StepResult<any, any, any, any>>,
  { state, stateBase, statePatch }: StateWrite,
  checkpoint: boolean,
  stepPatches: Record<string, StatePatchOp[]> = {},
) {
  const entries: EntryInput[] = Object.entries(steps).map(([stepId, result]) => ({
    kind: 'step',
    step_id: stepId,
    payload: result,
  }));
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

/** A `state-draft` entry's payload. */
type DraftPayload = { state: Record<string, any> } | { on: StateVersion; ops: StatePatchOp[] };

/**
 * Upserts a storage v2 run's header, adds `entryCount` (the number of entries the write adds) to
 * its `lastSeq`, for {@link insertEntries} to number them up to, and returns the new `lastSeq` and
 * the `runToken` (picked when the write creates the run, otherwise the stored one). A checkpoint's
 * state entries come last, so its `startStateSeq` is the new `lastSeq`; an append keeps the stored
 * one unless given `startStateSeq`. A new run's state columns start empty, for
 * {@link updateStateColumns} to apply the write to. With `gate`, nothing is written unless its fence
 * is the run's current claim.
 */
function upsertHeader(
  run: RunWrite,
  entryCount: number,
  write: { checkpoint: true } | { checkpoint: false; startStateSeq?: number },
  gate?: RunFenceCheck,
): SqliteStatement {
  const now = new Date().toISOString();
  const startStateSeq = write.checkpoint
    ? { insert: '?', update: `${TABLE_WORKFLOW_RUNS}.lastSeq + excluded.lastSeq`, args: [entryCount] }
    : {
        insert: 'COALESCE(?, 0)',
        update: `COALESCE(?, ${TABLE_WORKFLOW_RUNS}.startStateSeq)`,
        args: [write.startStateSeq ?? null],
      };
  const row = `?, ?, ?, ?, ?, jsonb(?), ?, ${startStateSeq.insert}, 0, 0, 0, 0, NULL, ?, ?, ?`;
  return {
    sql: `INSERT INTO ${TABLE_WORKFLOW_RUNS}
        (workflow_name, run_id, resourceId, threadId, status, header, lastSeq, startStateSeq, stateShared, ${STATE_COLUMNS}, runToken, createdAt, updatedAt)
      ${gate ? `SELECT ${row} WHERE ${runFenceCondition(gate)}` : `VALUES (${row})`}
      ON CONFLICT(workflow_name, run_id) DO UPDATE SET
        resourceId = COALESCE(excluded.resourceId, ${TABLE_WORKFLOW_RUNS}.resourceId), threadId = excluded.threadId,
        status = excluded.status, header = excluded.header, lastSeq = ${TABLE_WORKFLOW_RUNS}.lastSeq + excluded.lastSeq,
        startStateSeq = ${startStateSeq.update}, updatedAt = excluded.updatedAt
      RETURNING lastSeq, runToken`,
    args: [
      run.workflowName,
      run.runId,
      run.resourceId ?? null,
      run.threadId ?? null,
      run.header.status,
      safeStringify(run.header),
      entryCount,
      ...startStateSeq.args,
      crypto.randomUUID(),
      now,
      now,
      ...(gate ? runFenceArgs(gate) : []),
      ...(write.checkpoint ? [] : startStateSeq.args),
    ],
  };
}

/**
 * Inserts the entries in the JSON array parameter after the run's header has been bumped by
 * their count, numbering them up to the header's `lastSeq`. A `step` entry's `first_seq` is the
 * first-write position of the step's earlier entries (null when it has none), which an append then
 * deletes (`deleteReplacedSteps`). `-> '$.payload'` keeps a JSON null apart from an undefined
 * payload (dropped by `JSON.stringify`), which becomes SQL NULL. A `continued` entry takes the
 * payload of the step's latest stored `step` entry with `metadata.__continuationStarted` set, so
 * that result never leaves the database. Like `continuedResult`, a `metadata` that isn't an object
 * (absent or null on a row an older worker wrote) counts as `{}`. The select reads the table before
 * the insert writes it.
 * Args: entry count, entries JSON, workflow name, run id.
 */
const INSERT_ENTRIES = `INSERT INTO ${TABLE_WORKFLOW_RUN_ENTRIES} (workflow_name, run_id, seq, kind, step_id, payload, first_seq)
  SELECT h.workflow_name, h.run_id, h.lastSeq - ? + j.key + 1, j.value ->> '$.kind', j.value ->> '$.step_id',
    CASE WHEN j.value ->> '$.continued' THEN (
      SELECT jsonb_set(o.payload, '$.metadata', json_patch(
        CASE WHEN json_type(o.payload, '$.metadata') = 'object' THEN o.payload -> '$.metadata' ELSE '{}' END,
        '{"__continuationStarted":true}'
      )) FROM ${TABLE_WORKFLOW_RUN_ENTRIES} o
      WHERE o.workflow_name = h.workflow_name AND o.run_id = h.run_id AND o.kind = 'step' AND o.step_id = j.value ->> '$.step_id'
      ORDER BY o.seq DESC LIMIT 1
    ) ELSE jsonb(j.value -> '$.payload') END,
    CASE WHEN j.value ->> '$.kind' = 'step' THEN (
      SELECT MIN(COALESCE(o.first_seq, o.seq)) FROM ${TABLE_WORKFLOW_RUN_ENTRIES} o
      WHERE o.workflow_name = h.workflow_name AND o.run_id = h.run_id AND o.kind = 'step' AND o.step_id = j.value ->> '$.step_id'
    ) END
  FROM ${TABLE_WORKFLOW_RUNS} h, json_each(?) j
  WHERE h.workflow_name = ? AND h.run_id = ?`;

function insertEntries(run: { workflowName: string; runId: string }, entries: EntryInput[]): SqliteStatement {
  return { sql: INSERT_ENTRIES, args: [entries.length, safeStringify(entries), run.workflowName, run.runId] };
}

/**
 * After `insertEntries` appended `entries`, deletes the `step` and `step-patch` entries before them
 * of each step they add a `step` entry for: that entry replaces them. None when there is no such step.
 */
function deleteReplacedSteps(
  run: { workflowName: string; runId: string },
  entries: EntryInput[],
): SqliteStatement | undefined {
  const stepIds = entries.filter(entry => entry.kind === 'step').map(entry => entry.step_id);
  if (!stepIds.length) return undefined;
  return {
    sql: `DELETE FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
      WHERE workflow_name = ? AND run_id = ? AND kind IN ('step', 'step-patch') AND step_id IN (SELECT value FROM json_each(?))
        AND seq <= (SELECT lastSeq FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?) - ?`,
    args: [run.workflowName, run.runId, JSON.stringify(stepIds), run.workflowName, run.runId, entries.length],
  };
}

/** The state columns of a storage v2 run row (`StoredStateColumns`). */
const STATE_COLUMNS = 'stateSeq, statePatchCount, statePatchBytes, stateBytes';
/** The columns of a `StoredWorkflowRunHeader`. */
const HEADER_COLUMNS = `json(header) AS header, lastSeq, startStateSeq, runToken, ${STATE_COLUMNS}`;

/**
 * Applies a write's `StateColumnsWrite` to the run's state columns, as `applyStateColumnsWrite`
 * does, once the write's header upsert has set the run's new `lastSeq`.
 */
function updateStateColumns(run: { workflowName: string; runId: string }, write: StateColumnsWrite): SqliteStatement {
  return {
    sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET stateSeq = lastSeq,
        statePatchCount = CASE WHEN ?3 THEN 0 ELSE statePatchCount END + ?5,
        statePatchBytes = CASE WHEN ?3 THEN 0 ELSE statePatchBytes END + ?6,
        stateBytes = CASE WHEN ?3 THEN ?4 ELSE stateBytes END
      WHERE workflow_name = ?1 AND run_id = ?2`,
    args: [run.workflowName, run.runId, write.reset ? 1 : 0, write.stateBytes, write.patchCount, write.patchBytes],
  };
}

function stateColumnsOf(row: Record<string, SqliteValue>): StoredStateColumns {
  return {
    stateSeq: Number(row.stateSeq),
    statePatchCount: Number(row.statePatchCount),
    statePatchBytes: Number(row.statePatchBytes),
    stateBytes: row.stateBytes === null ? null : Number(row.stateBytes),
  };
}

/** A row of {@link HEADER_COLUMNS}. */
function storedHeader(row: Record<string, SqliteValue>): StoredWorkflowRunHeader {
  return {
    header: JSON.parse(row.header as string),
    lastSeq: Number(row.lastSeq),
    startStateSeq: Number(row.startStateSeq),
    runToken: row.runToken as string,
    ...stateColumnsOf(row),
  };
}

/** What a header-less append returns: the run's new `lastSeq`, its `runToken` and state columns. */
type AppendedRow = { lastSeq: number; runToken: string } & StoredStateColumns;

/** With a header patch, an append also returns whether it applied and the header after the write. */
type PatchedAppendRow = AppendedRow & { headerApplied?: boolean; header?: WorkflowRunHeader };

/**
 * The run a `state-base` entry's payload names: the expressions of the state base index, which
 * a lookup must repeat exactly to use it.
 */
const STATE_BASE_WORKFLOW_EXPR = `payload ->> '$.workflowName'`;
const STATE_BASE_RUN_EXPR = `payload ->> '$.runId'`;

/**
 * The summary snapshot `listWorkflowRuns({ summary: true })` returns, built from the JSON column
 * `state` (a v1 snapshot or a storage v2 header): `status` (the `status` expression) and
 * `timestamp` when set, and `parentWorkflow` with only its `workflowId` and `runId` when both are
 * non-empty strings. Only these paths are read, so `context` is never sent. `json_object()` keeps
 * a SQL NULL as a JSON null, and patching `{}` with it drops those keys.
 */
function summarySnapshotSql(state: string, status: string): string {
  const workflowId = `json_extract(${state}, '$.parentWorkflow.workflowId')`;
  const runId = `json_extract(${state}, '$.parentWorkflow.runId')`;
  const hasParent = `json_type(${state}, '$.parentWorkflow.workflowId') = 'text' AND json_type(${state}, '$.parentWorkflow.runId') = 'text'
      AND ${workflowId} <> '' AND ${runId} <> ''`;
  return `json_patch('{}', json_object(
      'status', ${status},
      'timestamp', json_extract(${state}, '$.timestamp'),
      'parentWorkflow', CASE WHEN ${hasParent} THEN json_object('workflowId', ${workflowId}, 'runId', ${runId}) END))`;
}

/**
 * A JSON array of {@link EntryRow} for the storage v2 run `alias` refers to: each step's
 * latest entry (with the step's first-write position as `first_seq`, also from entries written
 * before `first_seq` existed), the step patches after it (for `latestStepResults`), and the entries
 * `materializeState` uses for the latest state: the latest full state or state base and every
 * state patch after it. Drafts are left out.
 *
 * With `summary`, successful steps other than `input` come back as their summary, built here
 * so their data is never sent, unless step patches follow it (the caller summarizes the patched
 * result instead). Like `summarizeStepResult`, it keeps a field that is JSON null
 * and leaves out one that is absent. It then takes one arg, `STEP_RESULT_SUMMARY_FIELDS` as
 * JSON, bound where this SQL sits in the statement.
 */
function entriesSql(alias: string, { summary }: { summary?: boolean } = {}): string {
  let payload = 'json(x.payload)';
  if (summary) {
    const summarized = `(x.kind = 'step' AND x.step_id <> 'input' AND x.payload ->> '$.status' = 'success'
      AND (x.patch_seq IS NULL OR x.patch_seq < x.seq))`;
    payload = `json(CASE WHEN ${summarized} THEN (
          SELECT json_group_object(f.key, json(x.payload -> f.fullkey))
          FROM json_each(x.payload) f WHERE f.key IN (SELECT value FROM json_each(?))
        ) ELSE x.payload END), 'summarized', ${summarized}`;
  }
  return `(SELECT json_group_array(json_object(
        'seq', x.seq, 'first_seq', x.first_seq, 'kind', x.kind, 'step_id', x.step_id,
        'absent', x.payload IS NULL, 'payload', ${payload}
      ))
    FROM (
      SELECT e.seq, e.kind, e.step_id, e.payload,
        ROW_NUMBER() OVER (PARTITION BY e.kind, e.step_id ORDER BY e.seq DESC) AS rn,
        MIN(COALESCE(e.first_seq, e.seq)) OVER (PARTITION BY e.kind, e.step_id) AS first_seq,
        MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
        MAX(CASE WHEN e.kind = 'step-patch' THEN e.seq END) OVER (PARTITION BY e.step_id) AS patch_seq,
        MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
      FROM ${TABLE_WORKFLOW_RUN_ENTRIES} e
      WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id AND e.kind <> 'state-draft'
    ) x
    WHERE CASE x.kind
      WHEN 'step' THEN x.rn = 1
      WHEN 'step-patch' THEN x.seq > x.step_seq
      ELSE x.base_seq IS NULL OR x.seq >= x.base_seq
    END)`;
}

/**
 * A JSON array of {@link EntryRow} with the entries `materializeState` uses for the state of the
 * storage v2 run `alias` refers to as of a version. For a draft, every state entry up to it, as
 * the drafts it is on can build on any earlier version; otherwise the latest full state or state
 * base up to it and the state patches after it. Takes two args, bound where this SQL sits in the
 * statement: the version's `seq` (null for the latest), then 1 when it is a draft, else 0.
 */
function stateEntriesSql(alias: string): string {
  return `(SELECT json_group_array(json_object(
        'seq', x.seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL, 'payload', json(x.payload)
      ))
    FROM (
      SELECT e.seq, e.kind, e.step_id, e.payload,
        MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
      FROM ${TABLE_WORKFLOW_RUN_ENTRIES} e
      WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id
        AND e.kind NOT IN ('step', 'step-patch') AND e.seq <= COALESCE(?, ${alias}.lastSeq)
    ) x
    WHERE ? OR (x.kind <> 'state-draft' AND (x.base_seq IS NULL OR x.seq >= x.base_seq)))`;
}

/**
 * A JSON array of {@link EntryRow} for some steps of the storage v2 run `alias` refers to: each
 * step's latest entry up to a `seq` (with the step's first-write position as `first_seq`) and the
 * step patches after it (for `latestStepResults`). Takes three args, bound where this SQL sits in
 * the statement: the step ids as a JSON array, then the `seq` to read up to (null for the latest),
 * bound twice.
 */
function stepEntriesSql(alias: string): string {
  return `(SELECT json_group_array(json_object(
        'seq', x.seq, 'first_seq', x.first_seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL, 'payload', json(x.payload)
      ))
    FROM (
      SELECT e.seq, e.kind, e.step_id, e.payload,
        MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
        MIN(CASE WHEN e.kind = 'step' THEN COALESCE(e.first_seq, e.seq) END) OVER (PARTITION BY e.step_id) AS first_seq
      FROM ${TABLE_WORKFLOW_RUN_ENTRIES} e
      WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id AND e.kind IN ('step', 'step-patch')
        AND e.step_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR e.seq <= ?)
    ) x
    WHERE x.seq >= x.step_seq)`;
}

/** `entriesSql`, `stateEntriesSql` or `stepEntriesSql` rows, in `seq` order. */
function entryRows(json: string): EntryRow[] {
  return (JSON.parse(json) as EntryRow[]).sort((a, b) => a.seq - b.seq);
}

/** The entries of {@link entryRows}; an undefined payload reads back as undefined, as in v1. */
function toEntries(rows: EntryRow[]): WorkflowRunEntry[] {
  return rows.map((row): WorkflowRunEntry => {
    const payload = row.absent ? undefined : row.payload;
    switch (row.kind) {
      case 'step':
        return {
          seq: row.seq,
          kind: 'step',
          stepId: row.step_id!,
          result: payload,
          ...(row.first_seq != null && { firstSeq: row.first_seq }),
        };
      case 'step-patch':
        return { seq: row.seq, kind: 'step-patch', stepId: row.step_id!, ops: payload as StatePatchOp[] };
      case 'state':
        return { seq: row.seq, kind: 'state', state: payload as Record<string, any> };
      case 'state-patch':
        return { seq: row.seq, kind: 'state-patch', ops: payload as StatePatchOp[] };
      case 'state-base':
        return { seq: row.seq, kind: 'state-base', base: payload as StateRef };
      case 'state-draft': {
        const draft = payload as DraftPayload;
        return 'state' in draft
          ? { seq: row.seq, kind: 'state-draft', state: draft.state }
          : { seq: row.seq, kind: 'state-draft', on: draft.on, ops: draft.ops };
      }
    }
  });
}

/**
 * A step result written by a guarded continuation: the given result, keeping the stored
 * metadata it doesn't override, and marked so the continuation doesn't start again.
 */
function continuedResult(
  stored: { metadata?: Record<string, any> } | undefined,
  given: StepResult<any, any, any, any>,
): StepResult<any, any, any, any> {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/**
 * The predecessor result a start guard retires along with the step it starts: only while the
 * stored predecessor is still the successful occurrence the guard continues from.
 */
function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, StepResult<any, any, any, any>] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous) return undefined;
  const stored = context[previous.stepId] as StepResult<any, any, any, any> | undefined;
  if (!isRetiredBy(stored, stepId, previous)) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

/**
 * The arguments of `appendWorkflowRunEntriesContinuing`, as `WorkflowRunContinuingAppend` in
 * `@mastra/core` declares them. Declared here from types every core in the peer range exports, so
 * the emitted declarations still type-check against a core older than that type. The check below
 * keeps the two the same.
 */
type ContinuingAppendArgs = {
  workflowName: string;
  runId: string;
  steps: Record<string, StepResult<any, any, any, any>>;
  statePatch?: StatePatchOp[];
  requestContext?: Record<string, any>;
  headerPatch?: UpdateWorkflowStateOptions;
  fence?: RunFence;
} & (
  | {
      continued: { stepId: string; eventId: string };
      startGuard: Omit<WorkflowStepStartGuard, 'previousStep'>;
      completionGuard?: undefined;
    }
  | {
      continued: { stepId: string; eventId?: never };
      completionGuard: WorkflowStepCompletionGuard & { pruneOnly: true };
      startGuard?: undefined;
    }
);

// Identical types, not only mutually assignable ones: an optional field on one side only differs.
type SameType<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
// Fails the build (`tsc -p tsconfig.build.json`) when the two types differ. It names core's type
// only in an expression, so the emitted declarations don't import it.
void (true satisfies SameType<ContinuingAppendArgs, WorkflowRunContinuingAppend>);

/**
 * Sets `key` as an own property, so a step id such as `__proto__` stays a key of the record
 * rather than setting its prototype.
 */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Whether starting `stepId` retires the stored predecessor `previous` names: only while the stored
 * predecessor is still the successful occurrence `previous.eventId` started.
 */
function isRetiredBy(
  stored: { status?: unknown; metadata?: Record<string, any> | null } | null | undefined,
  stepId: string,
  previous: { stepId: string; eventId: string },
): boolean {
  return previous.stepId !== stepId && stored?.status === 'success' && stored.metadata?.startedBy === previous.eventId;
}

type Queryable = { execute: Client['execute'] };

function toRunOwnershipRecord(runId: string, row: Record<string, SqliteValue>): RunOwnershipRecord {
  const leaseExpiresAt = row.leaseExpiresAt === null ? null : Number(row.leaseExpiresAt);
  return {
    runId,
    generation: Number(row.generation),
    ownerId: String(row.ownerId),
    leaseExpiresAt: leaseExpiresAt === null ? null : new Date(leaseExpiresAt),
    live: leaseExpiresAt !== null && leaseExpiresAt > Number(row.nowMs),
    updatedAt: new Date(Number(row.updatedAt)),
  };
}

export class WorkflowsLibSQL extends WorkflowsStorage {
  /**
   * Workflow run snapshots accumulate as runs execute. Anchored on `updatedAt`
   * (last activity) so suspended/long-running runs are not pruned by start age.
   *
   * Run ownership rows are anchored on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's row is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    workflowSnapshot: { table: TABLE_WORKFLOW_SNAPSHOT, column: 'updatedAt', indexed: true },
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: true, anchorType: 'epoch-ms' },
  };

  #db: LibSQLDB;
  #client: Client;
  /**
   * A client passed in by the caller may be a raw single-connection client (`:memory:` or an
   * embedded replica) that fails a call with `TRANSACTION_ACTIVE` while a store transaction is
   * open, instead of waiting. Clients the store built (gated local clients, remote clients) don't
   * need this, so their reads stay unlocked.
   */
  #gateReads: boolean;
  private readonly executeWithRetry: <T>(operationFn: () => Promise<T>, operationDescription: string) => Promise<T>;

  constructor(config: LibSQLDomainConfig) {
    super();
    const client = resolveClient(config);
    const maxRetries = config.maxRetries ?? 5;
    const initialBackoffMs = config.initialBackoffMs ?? 500;

    this.#client = client;
    this.#gateReads = !readsAreGated(client);
    this.#db = new LibSQLDB({ client, maxRetries, initialBackoffMs, getLogger: () => this.logger });
    this.executeWithRetry = createExecuteWriteOperationWithRetry({
      getLogger: () => this.logger,
      maxRetries,
      initialBackoffMs,
    });

    // Set PRAGMA settings to help with database locks
    // Note: This is async but we can't await in constructor, so we'll handle it as a fire-and-forget
    this.setupPragmaSettings().catch(err =>
      this.logger.warn('LibSQL Workflows: Failed to setup PRAGMA settings.', err),
    );
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  private parseWorkflowRun(row: Record<string, any>): WorkflowRun {
    let parsedSnapshot: WorkflowRunState | string = row.snapshot as string;
    if (typeof parsedSnapshot === 'string') {
      try {
        parsedSnapshot = JSON.parse(row.snapshot as string) as WorkflowRunState;
      } catch (e) {
        this.logger.warn(`Failed to parse snapshot for workflow ${row.workflow_name}: ${e}`);
      }
    }
    return {
      workflowName: row.workflow_name as string,
      runId: row.run_id as string,
      snapshot: parsedSnapshot,
      resourceId: row.resourceId as string,
      createdAt: new Date(row.createdAt as string),
      updatedAt: new Date(row.updatedAt as string),
    };
  }

  async init(): Promise<void> {
    const schema = TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT];
    await this.#db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema });
    // Add resourceId column for backwards compatibility
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_SNAPSHOT,
      schema,
      ifNotExists: ['resourceId'],
    });
    await this.#db.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
    for (const [tableName, config] of Object.entries(WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS)) {
      await this.#db.createTable({
        tableName: tableName as TABLE_NAMES,
        schema: config.columns,
        compositePrimaryKey: config.compositePrimaryKey,
      });
    }
    // Runs tables created by @mastra/libsql 1.30.0-alpha.0 lack the state columns.
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES,
      schema: WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS[TABLE_WORKFLOW_RUNS].columns,
      ifNotExists: ['stateSeq', 'statePatchCount', 'statePatchBytes', 'stateBytes'],
    });
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES,
      schema: WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS[TABLE_WORKFLOW_RUN_ENTRIES].columns,
      ifNotExists: ['first_seq'],
    });
    await withClientWriteLock(this.#client, () =>
      ensureIndexes(
        this.#client,
        [
          `CREATE INDEX IF NOT EXISTS mastra_workflow_runs_name_createdat_idx ON ${TABLE_WORKFLOW_RUNS} (workflow_name, createdAt DESC)`,
          `CREATE INDEX IF NOT EXISTS mastra_workflow_runs_name_status_createdat_idx ON ${TABLE_WORKFLOW_RUNS} (workflow_name, status, createdAt DESC)`,
          `CREATE INDEX IF NOT EXISTS mastra_workflow_runs_threadid_idx ON ${TABLE_WORKFLOW_RUNS} (threadId)`,
          // Backs the latest-entry-per-step read.
          `CREATE INDEX IF NOT EXISTS mastra_workflow_run_entries_step_idx ON ${TABLE_WORKFLOW_RUN_ENTRIES} (workflow_name, run_id, kind, step_id, seq)`,
          // Backs finding the runs built on a run's state, to detach them when it is deleted.
          `CREATE INDEX IF NOT EXISTS mastra_workflow_run_entries_state_base_idx ON ${TABLE_WORKFLOW_RUN_ENTRIES}
            (${STATE_BASE_WORKFLOW_EXPR}, ${STATE_BASE_RUN_EXPR}) WHERE kind = 'state-base'`,
          // Backs resource-filtered listings and pagination counts over v1 snapshots and storage v2 runs.
          `CREATE INDEX IF NOT EXISTS mastra_workflow_snapshot_resourceid_createdat_idx ON ${TABLE_WORKFLOW_SNAPSHOT} (resourceId, createdAt DESC)`,
          // Backs status-filtered v1 listings and counts; the expression is `listWorkflowRuns`' v1 status predicate.
          `CREATE INDEX IF NOT EXISTS mastra_workflow_snapshot_status_createdat_idx ON ${TABLE_WORKFLOW_SNAPSHOT} (json_extract(snapshot, '$.status'), createdAt DESC)`,
          `CREATE INDEX IF NOT EXISTS mastra_workflow_runs_resourceid_createdat_idx ON ${TABLE_WORKFLOW_RUNS} (resourceId, createdAt DESC)`,
          `CREATE INDEX IF NOT EXISTS mastra_workflow_runs_status_createdat_idx ON ${TABLE_WORKFLOW_RUNS} (status, createdAt DESC)`,
        ].map(sql => ({ sql, args: [] })),
      ),
    );
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.deleteData({ tableName: TABLE_WORKFLOW_SNAPSHOT });
    await this.#db.deleteData({ tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES });
    await this.#db.deleteData({ tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES });
    await this.#db.deleteData({ tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES });
  }

  supportsRunFencing(): boolean {
    return true;
  }

  /** @experimental */
  supportsRunJournal(): boolean {
    return true;
  }

  supportsVersionedRunStatus(): boolean {
    return true;
  }

  supportsAppendHeaderPatch(): boolean {
    return true;
  }

  supportsWorkflowStepGuards(): boolean {
    return true;
  }

  #runFenceCheck(fence: RunFence | undefined, runId: string, operation: string): RunFenceCheck | undefined {
    const resolved = resolveRunFence(this, fence, runId);
    return resolved && { claimsTable: TABLE_WORKFLOW_RUN_OWNERS, fence: resolved, operation };
  }

  /** The fence to gate a storage v2 write's statements on: set when `#writeRun` sends them as one fenced batch. */
  #batchGate(
    check: RunFenceCheck | undefined,
    {
      expectedStatus,
      stateBase,
      expectedLastTriggerEventId,
      requireStoredRun,
      expectedRunToken,
    }: {
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      stateBase?: StateRef;
      expectedLastTriggerEventId?: string | null;
      requireStoredRun?: boolean;
      expectedRunToken?: string;
    },
  ): RunFenceCheck | undefined {
    return expectedStatus === undefined &&
      stateBase === undefined &&
      expectedLastTriggerEventId === undefined &&
      !requireStoredRun &&
      expectedRunToken === undefined
      ? check
      : undefined;
  }

  /**
   * Runs a storage v2 write's statements behind the run's fence. With `expectedStatus` or
   * `stateBase` or `expectedLastTriggerEventId`, in a write transaction that first reads the stored
   * run: it writes nothing (resolving to null) when the run is stored and its status doesn't match
   * `expectedStatus` or its last applied trigger event isn't `expectedLastTriggerEventId`, or when
   * `requireStoredRun` is set and the run isn't stored, or when the stored run's `runToken` isn't
   * `expectedRunToken` (its id reused after a delete), and throws when the state version
   * `stateBase` names isn't stored. Without any of them, a fenced write is one batch, its
   * statements gated on `#batchGate`'s fence.
   */
  #writeRun(
    check: RunFenceCheck | undefined,
    run: RunWrite,
    guards: {
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      stateBase?: StateRef;
      expectedLastTriggerEventId?: string | null;
      requireStoredRun?: boolean;
      expectedRunToken?: string;
    },
    statements: SqliteStatement[],
  ): Promise<SqliteResultSet[] | null> {
    const { expectedStatus, stateBase, expectedLastTriggerEventId, requireStoredRun, expectedRunToken } = guards;
    const gate = this.#batchGate(check, guards);
    if (gate) return runFencedBatch(this.#client, gate, statements);
    const readsRun =
      expectedStatus !== undefined ||
      expectedLastTriggerEventId !== undefined ||
      requireStoredRun ||
      expectedRunToken !== undefined;
    if (stateBase === undefined && !readsRun) {
      return withRunFence(this.#client, undefined, writer => writer.batch(statements));
    }
    return inWriteTransaction(this.#client, async tx => {
      if (check) await assertRunFence(tx, check);
      if (readsRun) {
        const { rows } = await tx.execute({
          sql: `SELECT status, runToken, json_extract(header, '$.appliedTriggerEventIds[#-1]') AS lastTriggerEventId
            FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
          args: [run.workflowName, run.runId],
        });
        const stored = rows[0];
        // A run read and then deleted (finished, its snapshot declined) isn't created again.
        if (!stored && requireStoredRun) return null;
        if (stored && expectedRunToken !== undefined && stored.runToken !== expectedRunToken) return null;
        if (stored && !matchesExpectedWorkflowStatus(stored.status as WorkflowRunStatus, expectedStatus)) return null;
        if (
          stored &&
          expectedLastTriggerEventId !== undefined &&
          (stored.lastTriggerEventId ?? null) !== expectedLastTriggerEventId
        ) {
          return null;
        }
      }
      if (stateBase !== undefined) {
        // Up to the base run's `lastSeq` as stored before this write: a run can only build on state
        // that already exists, so state bases can't form a loop.
        const { rows } = await tx.execute({
          sql: `SELECT 1 FROM ${TABLE_WORKFLOW_RUN_ENTRIES} WHERE workflow_name = ? AND run_id = ?
            AND CASE WHEN ? THEN kind = 'state-draft' AND seq = ? ELSE kind IN ('state', 'state-base') AND seq <= ? END
            AND ? <= (SELECT lastSeq FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?)
            LIMIT 1`,
          args: [
            stateBase.workflowName,
            stateBase.runId,
            stateBase.draft ? 1 : 0,
            stateBase.seq,
            stateBase.seq,
            stateBase.seq,
            stateBase.workflowName,
            stateBase.runId,
          ],
        });
        if (!rows[0]) {
          throw new Error(
            `Workflow run ${run.workflowName}/${run.runId} builds on state version ${stateBase.seq} of ${stateBase.workflowName}/${stateBase.runId}, which is not stored`,
          );
        }
      }
      const results: SqliteResultSet[] = [];
      for (const statement of statements) results.push(await tx.execute(statement));
      return results;
    });
  }

  /**
   * Selects v1 snapshot rows and storage v2 runs as one result, newest first. Each version
   * has its own WHERE clause; `null` leaves it out. Storage v2 rows carry their header and
   * entries, or in summary mode only the summary snapshot. `page` is appended to the
   * combined, ordered rows (e.g. `LIMIT 1`). Bind the v1 args, then the v2 args, then `page`'s.
   */
  #runsSql({
    v1Where,
    v2Where,
    summary,
    page = '',
  }: {
    v1Where: string | null;
    v2Where: string | null;
    summary?: boolean;
    page?: string;
  }): string {
    const branches: string[] = [];
    if (v1Where !== null) {
      const snapshot = summary
        ? summarySnapshotSql('snapshot', `json_extract(snapshot, '$.status')`)
        : 'json(snapshot)';
      branches.push(
        `SELECT workflow_name, run_id, resourceId, ${snapshot} AS snapshot, NULL AS header, createdAt, updatedAt, 1 AS version
         FROM ${TABLE_WORKFLOW_SNAPSHOT} ${v1Where}`,
      );
    }
    if (v2Where !== null) {
      const columns = summary
        ? `${summarySnapshotSql('header', 'status')} AS snapshot, NULL AS header`
        : 'NULL AS snapshot, json(header) AS header';
      branches.push(
        `SELECT workflow_name, run_id, resourceId, ${columns}, createdAt, updatedAt, 2 AS version
         FROM ${TABLE_WORKFLOW_RUNS} ${v2Where}`,
      );
    }
    const entries = summary ? '' : `, CASE WHEN p.version = 2 THEN ${entriesSql('p')} END AS entries`;
    return `SELECT p.*${entries}
      FROM (${branches.join(' UNION ALL ')} ORDER BY createdAt DESC ${page}) p
      ORDER BY p.createdAt DESC`;
  }

  /**
   * The `base` that `materializeState` takes for a run's entries (as of `at`, or latest): the state
   * version of another run it builds on (`stateBaseOf`), resolved recursively, else undefined. `{}`
   * when that run isn't stored. One query per run in the chain.
   */
  async #stateBase(
    q: Queryable,
    entries: readonly WorkflowRunEntry[],
    at?: StateVersion,
  ): Promise<Record<string, any> | undefined> {
    const ref = stateBaseOf(entries, at);
    if (!ref) return undefined;
    return (await this.#stateAt(q, ref.workflowName, ref.runId, ref)) ?? {};
  }

  /** A storage v2 run's state as of the version `at` (latest without it), or null when the run isn't stored. */
  async #stateAt(
    q: Queryable,
    workflowName: string,
    runId: string,
    at?: StateVersion,
  ): Promise<Record<string, any> | null> {
    const result = await q.execute({
      sql: `SELECT ${stateEntriesSql('r')} AS entries
        FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
      args: [at?.seq ?? null, at?.draft === true ? 1 : 0, workflowName, runId],
    });
    const row = result.rows[0];
    if (!row) return null;
    const entries = toEntries(entryRows(row.entries as string));
    return materializeState(entries, { at, base: await this.#stateBase(q, entries, at) });
  }

  /**
   * Before a run is deleted, stores the full state in place of every `state-base` entry built on
   * it, so the runs built on it keep reading the same state. Runs inside the delete's transaction.
   */
  async #detachStateChildren(q: Queryable, workflowName: string, runId: string): Promise<void> {
    const children = await q.execute({
      sql: `SELECT workflow_name, run_id, seq, json(payload) AS payload FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
        WHERE kind = 'state-base' AND ${STATE_BASE_WORKFLOW_EXPR} = ? AND ${STATE_BASE_RUN_EXPR} = ?`,
      args: [workflowName, runId],
    });
    const states = new Map<string, Record<string, any>>();
    for (const child of children.rows) {
      const ref: StateRef = JSON.parse(child.payload as string);
      const version = `${ref.seq}:${ref.draft === true}`;
      let state = states.get(version);
      if (!state) {
        state = (await this.#stateAt(q, workflowName, runId, ref)) ?? {};
        states.set(version, state);
      }
      await q.execute({
        sql: `UPDATE ${TABLE_WORKFLOW_RUN_ENTRIES} SET kind = 'state', payload = jsonb(?)
          WHERE workflow_name = ? AND run_id = ? AND seq = ?`,
        args: [safeStringify(state), child.workflow_name as string, child.run_id as string, child.seq as number],
      });
    }
  }

  /** Rebuilds a storage v2 run's `WorkflowRunState` from its header and `entriesSql` JSON. */
  async #materializeRun(q: Queryable, header: WorkflowRunHeader | string, rows: string): Promise<WorkflowRunState> {
    const parsedHeader: WorkflowRunHeader = typeof header === 'string' ? JSON.parse(header) : header;
    const entries = toEntries(entryRows(rows));
    return materializeWorkflowRun(parsedHeader, entries, await this.#stateBase(q, entries));
  }

  /** Parses a row of `#runsSql`. */
  async #parseRun(row: Record<string, any>): Promise<WorkflowRun> {
    if (Number(row.version) !== 2) return this.parseWorkflowRun(row);
    const snapshot = row.entries ? await this.#materializeRun(this.#client, row.header, row.entries) : row.snapshot;
    return { ...this.parseWorkflowRun({ ...row, snapshot }), storageVersion: 2 };
  }

  #runError(operation: string, workflowName: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('LIBSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { workflowName, runId },
      },
      error,
    );
  }

  async loadWorkflowRunHeader({
    workflowName,
    runId,
  }: {
    workflowName: string;
    runId: string;
  }): Promise<StoredWorkflowRunHeader | null> {
    try {
      const result = await this.#client.execute({
        sql: `SELECT ${HEADER_COLUMNS}, resourceId FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
        args: [workflowName, runId],
      });
      const row = result.rows[0];
      if (!row) return null;
      const header = storedHeader(row);
      return row.resourceId == null ? header : { ...header, resourceId: String(row.resourceId) };
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_HEADER', workflowName, runId, error);
    }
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
    try {
      const summary = successfulSteps === 'summary';
      // One statement, so the header and entries come from the same snapshot of the database.
      const result = await this.#client.execute({
        sql: `SELECT ${HEADER_COLUMNS}, ${entriesSql('r', { summary })} AS entries
          FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
        args: summary ? [JSON.stringify(STEP_RESULT_SUMMARY_FIELDS), workflowName, runId] : [workflowName, runId],
      });
      const run = result.rows[0];
      if (!run) return null;

      const rows = entryRows(run.entries as string);
      const entries = toEntries(rows);
      const summarizedInQuery = new Set(rows.filter(row => row.summarized).map(row => row.step_id));
      const steps: StoredWorkflowRun['steps'] = {};
      const summarizedStepIds: string[] = [];
      for (const [stepId, result] of latestStepResults(entries) as Map<string, StoredWorkflowRun['steps'][string]>) {
        steps[stepId] = result;
        if (summary && stepId !== 'input' && result?.status === 'success') {
          // The query leaves a step with patches after its latest entry in full.
          if (!summarizedInQuery.has(stepId)) steps[stepId] = summarizeStepResult(result);
          summarizedStepIds.push(stepId);
        }
      }
      const base = await this.#stateBase(this.#client, entries);
      return {
        ...storedHeader(run),
        state: materializeState(entries, { base }),
        steps,
        summarizedStepIds,
      };
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN', workflowName, runId, error);
    }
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
    try {
      // One statement, so the header checked and the steps read are the same version of the run:
      // each step's latest entry and the step patches after it.
      const result = await this.#client.execute({
        sql: `SELECT r.lastSeq, r.runToken, ${stepEntriesSql('r')} AS entries
          FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
        args: [JSON.stringify(stepIds), upToSeq ?? null, upToSeq ?? null, workflowName, runId],
      });
      const run = result.rows[0];
      if (!run) return null;
      if (expectedLastSeq !== undefined && Number(run.lastSeq) !== expectedLastSeq) return null;
      if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return null;
      return Object.fromEntries(latestStepResults(toEntries(entryRows(run.entries as string)))) as Record<
        string,
        StepResult<any, any, any, any>
      >;
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STEPS', workflowName, runId, error);
    }
  }

  async loadWorkflowRunStep({
    workflowName,
    runId,
    stepId,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
  }): Promise<(StoredWorkflowRunHeader & { steps: Record<string, StepResult<any, any, any, any>> }) | null> {
    try {
      // One statement, so the header and the step are the same version of the run: a write landing
      // between separate reads can't be half-seen.
      const result = await this.#client.execute({
        sql: `SELECT ${HEADER_COLUMNS}, resourceId, (SELECT json_group_array(json_object(
              'seq', x.seq, 'first_seq', x.first_seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL, 'payload', json(x.payload)
            ))
            FROM (
              SELECT e.seq, e.kind, e.step_id, e.payload,
                MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
                MIN(CASE WHEN e.kind = 'step' THEN COALESCE(e.first_seq, e.seq) END) OVER (PARTITION BY e.step_id) AS first_seq
              FROM ${TABLE_WORKFLOW_RUN_ENTRIES} e
              WHERE e.workflow_name = r.workflow_name AND e.run_id = r.run_id AND e.kind IN ('step', 'step-patch')
                AND e.step_id = ?
            ) x
            WHERE x.seq >= x.step_seq) AS entries
          FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
        args: [stepId, workflowName, runId],
      });
      const row = result.rows[0];
      if (!row) return null;
      const steps = Object.fromEntries(latestStepResults(toEntries(entryRows(row.entries as string)))) as Record<
        string,
        StepResult<any, any, any, any>
      >;
      return {
        ...storedHeader(row),
        ...(row.resourceId != null && { resourceId: String(row.resourceId) }),
        steps,
      };
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STEP', workflowName, runId, error);
    }
  }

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
    const check = this.#runFenceCheck(fence, runId, 'updateWorkflowRunHeader');
    try {
      return await this.executeWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            const result = await tx.execute({
              sql: `SELECT ${HEADER_COLUMNS} FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
              args: [workflowName, runId],
            });
            const row = result.rows[0];
            if (!row) return undefined;
            const stored = storedHeader(row);
            const { expectedStatus, ...patch } = opts;
            if (!matchesExpectedWorkflowStatus(stored.header.status, expectedStatus)) return undefined;
            const header = { ...stored.header, ...patch };
            await tx.execute({
              sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET header = jsonb(?), status = ?, updatedAt = ? WHERE workflow_name = ? AND run_id = ?`,
              args: [safeStringify(header), header.status, new Date().toISOString(), workflowName, runId],
            });
            return { ...stored, header };
          }),
        'updateWorkflowRunHeader',
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('UPDATE_WORKFLOW_RUN_HEADER', workflowName, runId, error);
    }
  }

  /**
   * One batch behind the write lock (see `#writeRun` for `expectedStatus` and `stateBase`): marking
   * the run a state base builds on as shared, the header upsert and its state columns, then the
   * deletion of the run's entries (only its steps when another run builds on its state, see
   * `stateShared`), then the new ones.
   */
  async writeWorkflowRunCheckpoint({
    fence,
    expectedStatus,
    expectedLastTriggerEventId,
    requireStoredRun,
    expectedRunToken,
    steps,
    state,
    stateBase,
    statePatch,
    ...run
  }: RunWrite & {
    steps: Record<string, StepResult<any, any, any, any>>;
    state?: Record<string, any>;
    stateBase?: StateRef;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
    expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    expectedLastTriggerEventId?: string | null;
    requireStoredRun?: boolean;
    expectedRunToken?: string;
  }): Promise<{ lastSeq: number; runToken: string } | null> {
    const entries = journalEntries(steps, { state, stateBase, statePatch }, true);
    const check = this.#runFenceCheck(fence, run.runId, 'writeWorkflowRunCheckpoint');
    try {
      const base = state === undefined ? stateBase : undefined;
      const guards = {
        expectedStatus,
        stateBase: base,
        expectedLastTriggerEventId,
        requireStoredRun,
        expectedRunToken,
      };
      const gate = this.#batchGate(check, guards);
      const gated = (statement: SqliteStatement) => (gate ? gateOnRunFence(statement, gate) : statement);
      const statements: SqliteStatement[] = [];
      if (base) {
        statements.push(
          gated({
            sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET stateShared = 1 WHERE workflow_name = ? AND run_id = ? AND NOT stateShared`,
            args: [base.workflowName, base.runId],
          }),
        );
      }
      const upsert = statements.push(upsertHeader(run, entries.length, { checkpoint: true }, gate)) - 1;
      statements.push(
        gated(updateStateColumns(run, stateColumnsWrite({ state, stateBase, statePatch }, true)!)),
        gated({
          sql: `DELETE FROM ${TABLE_WORKFLOW_RUN_ENTRIES} WHERE workflow_name = ? AND run_id = ?
            AND (kind IN ('step', 'step-patch') OR NOT (SELECT stateShared FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?))`,
          args: [run.workflowName, run.runId, run.workflowName, run.runId],
        }),
        gated(insertEntries(run, entries)),
      );
      const results = await this.executeWithRetry(
        () => this.#writeRun(check, run, guards, statements),
        'writeWorkflowRunCheckpoint',
      );
      if (!results) return null;
      const header = results[upsert]!.rows[0]!;
      return { lastSeq: Number(header.lastSeq), runToken: header.runToken as string };
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('WRITE_WORKFLOW_RUN_CHECKPOINT', run.workflowName, run.runId, error);
    }
  }

  /**
   * With a header, one batch behind the write lock (see `#writeRun` for `expectedStatus`): the
   * header upsert adds the entry count to `lastSeq`, and the insert numbers the entries up to it,
   * so writes to one run never interleave. Header-less, `#appendWithoutHeader` in a write
   * transaction, or `#appendGuarded` when the write carries step guards; a header patch is applied
   * in the same transaction.
   */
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
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
    } & WorkflowRunAppendHeader,
  ): Promise<{ lastSeq: number; runToken: string; headerApplied?: boolean; header?: WorkflowRunHeader } | null> {
    const { workflowName, runId, steps, stepPatches, state, statePatch, startStateSeq, expectedStatus } = args;
    const entries = journalEntries(steps, { state, statePatch }, false, stepPatches);
    const write = stateColumnsWrite({ state, statePatch }, false);
    const check = this.#runFenceCheck(args.fence, runId, 'appendWorkflowRunEntries');
    const guarded = !!(args.startGuard || args.completionGuard);
    if (guarded && args.header) throw new Error('Step guards apply to header-less appends');
    if (args.headerPatch && args.header) throw new Error('A header patch applies to header-less appends');
    let row: PatchedAppendRow | null;
    try {
      if (args.header) {
        const run: RunWrite = {
          workflowName,
          runId,
          resourceId: args.resourceId,
          threadId: args.threadId,
          header: args.header,
        };
        const gate = this.#batchGate(check, { expectedStatus });
        const gated = (statement: SqliteStatement) => (gate ? gateOnRunFence(statement, gate) : statement);
        const statements = [upsertHeader(run, entries.length, { checkpoint: false, startStateSeq }, gate)];
        if (write) statements.push(gated(updateStateColumns(run, write)));
        statements.push(gated(insertEntries(run, entries)));
        const replaced = deleteReplacedSteps(run, entries);
        if (replaced) statements.push(gated(replaced));
        const results = await this.executeWithRetry(
          () => this.#writeRun(check, run, { expectedStatus }, statements),
          'appendWorkflowRunEntries',
        );
        if (!results) return null;
        const header = results[0]!.rows[0]!;
        return { lastSeq: Number(header.lastSeq), runToken: header.runToken as string };
      }
      row = await this.executeWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            if (guarded) return this.#appendGuarded(tx, args);
            return this.#appendWithoutHeader(tx, {
              workflowName,
              runId,
              entries,
              write,
              requestContext: args.requestContext,
              startStateSeq,
              expectedStatus,
              headerPatch: args.headerPatch,
            });
          }),
        'appendWorkflowRunEntries',
      );
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
    if (!row) return null;
    const { lastSeq, runToken, headerApplied, header, ...columns } = row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, runToken, ...(args.headerPatch && { headerApplied: !!headerApplied, header }) };
  }

  /**
   * `#appendGuarded` in a write transaction, with the marked step's entry copied from its stored
   * one by `insertEntries`, so its result is never read here.
   */
  async appendWorkflowRunEntriesContinuing(
    args: ContinuingAppendArgs,
  ): Promise<{ lastSeq: number; runToken: string; headerApplied?: boolean; header?: WorkflowRunHeader } | null> {
    const { workflowName, runId } = args;
    const check = this.#runFenceCheck(args.fence, runId, 'appendWorkflowRunEntriesContinuing');
    let row: PatchedAppendRow | null;
    try {
      row = await this.executeWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            return this.#appendGuarded(tx, args);
          }),
        'appendWorkflowRunEntriesContinuing',
      );
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
    if (!row) return null;
    const { lastSeq, runToken, headerApplied, header, ...columns } = row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, runToken, ...(args.headerPatch && { headerApplied: !!headerApplied, header }) };
  }

  /**
   * A header-less append of one step checked by its step guards against the run as stored, as
   * `updateWorkflowResults` checks a v1 snapshot. The write transaction holds the database's write
   * lock from the read through the append, so no other write lands between the check and the
   * write. Every statement goes through `tx`, or a single-connection client deadlocks.
   *
   * With `continued` (`appendWorkflowRunEntriesContinuing`), the step it names is written as its
   * stored result marked continued: under `startGuard` the predecessor, on the condition
   * `retiredPreviousStep` uses; under a prune, the guarded step itself. That step is read as
   * `status` and `metadata` only, which is what the condition and the prune's guard look at,
   * unless step patches follow its latest entry or its payload isn't a JSON object: then its stored
   * result is read as the guard read on `main` gives it, decides, and is written as
   * `continuedResult` makes it. Otherwise its entry is copied from the stored one in
   * SQL. A prune rejected as `stale` reads the step in full, for the result the rejection reports.
   */
  async #appendGuarded(
    tx: SqliteTransaction,
    {
      workflowName,
      runId,
      steps,
      stepPatches,
      state,
      statePatch,
      requestContext,
      startStateSeq,
      expectedStatus,
      startGuard,
      completionGuard,
      headerPatch,
      continued,
    }: {
      workflowName: string;
      runId: string;
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      requestContext?: Record<string, any>;
      startStateSeq?: number;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
      headerPatch?: UpdateWorkflowStateOptions;
      continued?: { stepId: string; eventId?: string };
    },
  ): Promise<PatchedAppendRow | null> {
    const pruneOnly = completionGuard?.pruneOnly;
    // A prune by name writes no step of its own: it guards the step it marks.
    const pruneByName = !!(pruneOnly && continued);
    const [stepId, ...others] = pruneByName ? [continued!.stepId] : Object.keys(steps);
    if (!stepId || others.length) throw new Error('A guarded append writes exactly one step');
    const previousStepId = startGuard?.previousStep?.stepId;
    const run = await this.#readGuardedRun(
      tx,
      workflowName,
      runId,
      pruneByName ? [] : [stepId, ...(previousStepId ? [previousStepId] : [])],
      (startGuard || pruneByName) && continued ? continued.stepId : undefined,
    );
    if (run && !matchesExpectedWorkflowStatus(run.header.status, expectedStatus)) return null;
    // The stored step `continued` names: its `status` and `metadata` only, or its full result
    // (`continuedFull`) when step patches follow its latest entry, since a patch can change
    // either, or when its payload isn't an object, which the guard must see as it is.
    let continuedStored: StepResult<any, any, any, any> | undefined;
    const continuedFull = !!run?.continued && (run.continued.patched || !run.continued.object);
    if (continuedFull) {
      const full = await this.#readGuardedRun(tx, workflowName, runId, [continued!.stepId]);
      continuedStored = full!.snapshot.context[continued!.stepId];
    } else if (run?.continued) {
      const { status, metadata } = run.continued;
      continuedStored = { status, metadata } as StepResult<any, any, any, any>;
    }
    if (pruneByName && continuedStored !== undefined) setOwn(run!.snapshot.context, stepId, continuedStored);
    try {
      // Throws `missing` when the run isn't stored.
      await this.#assertStepGuard(tx, { workflowName, runId, run, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!pruneByName || !isWorkflowStepConflictError(error) || error.reason !== 'stale') throw error;
      if (!continuedStored || continuedFull) throw error;
      // The rejection reports the stored result, which the read above left out.
      const full = await this.#readGuardedRun(tx, workflowName, runId, [stepId]);
      throw new WorkflowStepConflictError('stale', full!.snapshot.context[stepId]);
    }
    if (!run) return null;
    // A core in the peer range older than its own-key lookup lets the guard pass an unstored step named
    // like an `Object.prototype` member as an unstamped row; there is then no stored result to mark.
    if (pruneByName && continuedStored === undefined) throw new WorkflowStepConflictError('stale');

    const { context } = run.snapshot;
    const written: Record<string, StepResult<any, any, any, any>> = {};
    // The step whose entry `insertEntries` copies from its stored one.
    let copied: string | undefined;
    // Copying the `step` entry alone would drop the patches after it, so a result read in full is
    // written from here, as `main` wrote it.
    const markContinued = (id: string) => {
      if (continuedFull) setOwn(written, id, continuedResult(continuedStored, continuedStored!));
      else copied = id;
    };
    if (pruneByName) {
      markContinued(stepId);
    } else {
      const result = steps[stepId]!;
      setOwn(written, stepId, pruneOnly ? continuedResult(context[stepId], result) : result);
    }
    const retired = retiredPreviousStep(context, stepId, startGuard);
    if (retired) setOwn(written, retired[0], retired[1]);
    if (
      startGuard &&
      continued?.eventId !== undefined &&
      isRetiredBy(continuedStored, stepId, { stepId: continued.stepId, eventId: continued.eventId })
    ) {
      markContinued(continued.stepId);
    }
    // A prune only marks the step; like `updateWorkflowResults`, it leaves state and request context as stored.
    const stateWrite = pruneOnly ? {} : { state, statePatch };
    const entries = journalEntries(written, stateWrite, false, stepPatches);
    // After the step entries, where `journalEntries` would have put it.
    if (copied) {
      entries.splice(Object.keys(written).length, 0, {
        kind: 'step',
        step_id: copied,
        payload: undefined,
        continued: true,
      });
    }
    return this.#appendWithoutHeader(tx, {
      workflowName,
      runId,
      entries,
      write: stateColumnsWrite(stateWrite, false),
      requestContext: pruneOnly ? undefined : requestContext,
      startStateSeq,
      headerPatch,
    });
  }

  /**
   * The run's header and a snapshot holding only `stepIds`' latest results, in one statement on
   * `tx`, or null when the run isn't stored. Step guards only read the guarded step and its
   * predecessor, so the read under the write lock doesn't grow with the run.
   *
   * With `continuedStepId`, `continued` holds only that step's latest entry's `status` and
   * `metadata`, whether step patches follow it, and whether its payload is a JSON object (null when
   * it has no entry): what deciding whether to mark it, or the guard of a prune by name, takes
   * without its result.
   */
  async #readGuardedRun(
    tx: SqliteTransaction,
    workflowName: string,
    runId: string,
    stepIds: string[],
    continuedStepId?: string,
  ): Promise<{
    header: WorkflowRunHeader;
    snapshot: WorkflowRunState;
    continued: { status?: unknown; metadata?: Record<string, any> | null; object: boolean; patched: boolean } | null;
  } | null> {
    // `stepEntriesSql`'s `seq` limit, bound twice: none, so each step's latest entry.
    const noSeqLimit = null;
    const result = await tx.execute({
      sql: `SELECT json(r.header) AS header, ${stepEntriesSql('r')} AS entries,
          (SELECT json_object('status', o.payload -> '$.status', 'metadata', o.payload -> '$.metadata',
              'object', COALESCE(json_type(o.payload) = 'object', 0),
              'patched', EXISTS (
                SELECT 1 FROM ${TABLE_WORKFLOW_RUN_ENTRIES} p
                WHERE p.workflow_name = o.workflow_name AND p.run_id = o.run_id AND p.kind = 'step-patch'
                  AND p.step_id = o.step_id AND p.seq > o.seq
              ))
            FROM ${TABLE_WORKFLOW_RUN_ENTRIES} o
            WHERE o.workflow_name = r.workflow_name AND o.run_id = r.run_id AND o.kind = 'step' AND o.step_id = ?
            ORDER BY o.seq DESC LIMIT 1) AS continued
        FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
      args: [JSON.stringify(stepIds), noSeqLimit, noSeqLimit, continuedStepId ?? null, workflowName, runId],
    });
    const row = result.rows[0];
    if (!row) return null;
    const header: WorkflowRunHeader = JSON.parse(row.header as string);
    const continued = row.continued === null ? null : JSON.parse(row.continued as string);
    return {
      header,
      // No state base: the guards read step results only.
      snapshot: materializeWorkflowRun(header, toEntries(entryRows(row.entries as string))),
      continued: continued && { ...continued, object: !!continued.object, patched: !!continued.patched },
    };
  }

  /**
   * `assertWorkflowStepGuard` against a `#readGuardedRun` snapshot. A `completed` conflict carries
   * the whole run as stored, which core needs to recover the delivery, so it is read again in full.
   */
  async #assertStepGuard(
    tx: SqliteTransaction,
    {
      workflowName,
      runId,
      run,
      stepId,
      startGuard,
      completionGuard,
    }: {
      workflowName: string;
      runId: string;
      run: { header: WorkflowRunHeader; snapshot: WorkflowRunState } | null;
      stepId: string;
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
    },
  ): Promise<void> {
    try {
      assertWorkflowStepGuard({ snapshot: run?.snapshot ?? null, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!run || !isWorkflowStepConflictError(error) || error.reason !== 'completed') throw error;
      const full = await tx.execute({
        sql: `SELECT ${entriesSql('r')} AS entries FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
        args: [workflowName, runId],
      });
      const stored = await this.#materializeRun(tx, run.header, full.rows[0]!.entries as string);
      throw new WorkflowStepConflictError('completed', error.storedResult, stored.requestContext, stored);
    }
  }

  /**
   * A header-less append (`WorkflowRunAppendHeader`), inside a write transaction: adds the entries
   * after the run's `lastSeq`, merges `requestContext` into the header's (read and written here,
   * since SQLite's JSON merge is deep), and applies `write` to the state columns. Null when the run
   * isn't stored, or when its status doesn't match `expectedStatus`. With `headerPatch`, also
   * patches the header (and its status) when the stored status matches the patch's
   * `expectedStatus`, and returns whether it did and the header as written.
   */
  async #appendWithoutHeader(
    tx: SqliteTransaction,
    {
      workflowName,
      runId,
      entries,
      write,
      requestContext,
      startStateSeq,
      expectedStatus,
      headerPatch,
    }: {
      workflowName: string;
      runId: string;
      entries: EntryInput[];
      write: StateColumnsWrite | undefined;
      requestContext?: Record<string, any>;
      startStateSeq?: number;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      headerPatch?: UpdateWorkflowStateOptions;
    },
  ): Promise<PatchedAppendRow | null> {
    const run = { workflowName, runId };
    let header: string | undefined;
    let patchedStatus: WorkflowRunStatus | undefined;
    let patched: Pick<PatchedAppendRow, 'headerApplied' | 'header'> = {};
    if (requestContext !== undefined || headerPatch) {
      const stored = await tx.execute({
        sql: `SELECT json(header) AS header FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
        args: [workflowName, runId],
      });
      if (!stored.rows[0]) return null;
      let next: WorkflowRunHeader = JSON.parse(stored.rows[0].header as string);
      if (requestContext !== undefined) {
        next = { ...next, requestContext: { ...next.requestContext, ...requestContext } };
      }
      if (headerPatch) {
        const { expectedStatus: expectedHeaderStatus, ...patch } = headerPatch;
        // The write transaction holds the database's write lock, so the status read above is still current.
        if (matchesExpectedWorkflowStatus(next.status, expectedHeaderStatus)) {
          next = { ...next, ...patch };
          patchedStatus = next.status;
        }
      }
      const json = safeStringify(next);
      if (requestContext !== undefined || patchedStatus !== undefined) header = json;
      // Parsed back, so the header returned is the one stored, without what JSON drops.
      if (headerPatch) patched = { headerApplied: patchedStatus !== undefined, header: JSON.parse(json) };
    }
    const bumped = await tx.execute({
      sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET lastSeq = lastSeq + ?, startStateSeq = COALESCE(?, startStateSeq),
          ${header === undefined ? '' : 'header = jsonb(?),'}${patchedStatus === undefined ? '' : ' status = ?,'} updatedAt = ?
        WHERE workflow_name = ? AND run_id = ? AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))`,
      args: [
        entries.length,
        startStateSeq ?? null,
        ...(header === undefined ? [] : [header]),
        ...(patchedStatus === undefined ? [] : [patchedStatus]),
        new Date().toISOString(),
        workflowName,
        runId,
        ...Array(2).fill(expectedStatus === undefined ? null : JSON.stringify([expectedStatus].flat())),
      ],
    });
    if (!bumped.rowsAffected) return null;
    if (write) await tx.execute(updateStateColumns(run, write));
    await tx.execute(insertEntries(run, entries));
    const replaced = deleteReplacedSteps(run, entries);
    if (replaced) await tx.execute(replaced);
    const result = await tx.execute({
      sql: `SELECT lastSeq, runToken, ${STATE_COLUMNS} FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
      args: [workflowName, runId],
    });
    const row = result.rows[0]!;
    return { lastSeq: Number(row.lastSeq), runToken: row.runToken as string, ...stateColumnsOf(row), ...patched };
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
    const check = this.#runFenceCheck(fence, runId, 'mergeWorkflowRunStepResult');
    let written: { row: AppendedRow; result: StepResult<any, any, any, any> } | null;
    try {
      // The write transaction holds the database's write lock, so a concurrent merge into the step
      // has committed before the read.
      written = await this.executeWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            if (check) await assertRunFence(tx, check);
            // The step's latest entry and the step patches after it.
            const latest = await tx.execute({
              sql: `SELECT json_group_array(json_object(
                  'seq', seq, 'ord', seq, 'kind', kind, 'step_id', step_id, 'absent', payload IS NULL, 'payload', json(payload)
                )) AS entries
                FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
                WHERE workflow_name = ? AND run_id = ? AND step_id = ? AND kind IN ('step', 'step-patch')
                  AND seq >= (SELECT seq FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
                    WHERE workflow_name = ? AND run_id = ? AND kind = 'step' AND step_id = ?
                    ORDER BY seq DESC LIMIT 1)`,
              args: [workflowName, runId, stepId, workflowName, runId, stepId],
            });
            const entries = toEntries(entryRows(latest.rows[0]!.entries as string));
            const merged = mergeStepResult(
              latestStepResults(entries).get(stepId) as StepResult<any, any, any, any> | undefined,
              result,
            );
            const row = await this.#appendWithoutHeader(tx, {
              workflowName,
              runId,
              entries: journalEntries({ [stepId]: merged }, { statePatch }, false),
              write: stateColumnsWrite({ statePatch }, false),
              requestContext,
            });
            return row && { row, result: merged };
          }),
        'mergeWorkflowRunStepResult',
      );
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('MERGE_WORKFLOW_RUN_STEP_RESULT', workflowName, runId, error);
    }
    if (!written) return null;
    const { lastSeq, ...columns } = written.row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, result: written.result };
  }

  /** Rebuilds the full state in JS before picking `keys`: filtering in SQL would lose JSON types. */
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
    try {
      const state = await this.#stateAt(this.#client, workflowName, runId, seq === undefined ? undefined : { seq });
      return state && pickStateKeys(state, keys);
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STATE', workflowName, runId, error);
    }
  }

  /**
   * Unfenced: it writes the run's state as of `stateSeq`, which a stale owner rebuilds the same, and
   * only while that is still the run's latest state write.
   */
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
    const run = { workflowName, runId };
    await this.executeWithRetry(
      () =>
        inWriteTransaction(this.#client, async tx => {
          const bumped = await tx.execute({
            sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET lastSeq = lastSeq + 1
              WHERE workflow_name = ? AND run_id = ? AND stateSeq = ?`,
            args: [workflowName, runId, stateSeq],
          });
          if (!bumped.rowsAffected) return;
          await tx.execute(updateStateColumns(run, stateColumnsWrite({ state }, false)!));
          await tx.execute(insertEntries(run, [{ kind: 'state', step_id: null, payload: state }]));
        }),
      'writeStateCheckpoint',
    );
  }

  /**
   * One batch behind the write lock (or the run's fence): the header's `lastSeq` bump, then the
   * draft numbered at it.
   */
  async appendWorkflowRunStateDraft(
    args: { workflowName: string; runId: string } & (
      | { on: StateVersion; ops: StatePatchOp[] }
      | { state: Record<string, any> }
    ),
  ): Promise<{ seq: number }> {
    const { workflowName, runId } = args;
    const payload: DraftPayload =
      'state' in args
        ? { state: args.state }
        : { on: args.on.draft ? { seq: args.on.seq, draft: true } : { seq: args.on.seq }, ops: args.ops };
    let row: Record<string, SqliteValue> | undefined;
    const check = this.#runFenceCheck(undefined, runId, 'appendWorkflowRunStateDraft');
    const gate = check ? ` AND ${runFenceCondition(check)}` : '';
    const gateArgs = check ? runFenceArgs(check) : [];
    try {
      const statements = [
        {
          sql: `UPDATE ${TABLE_WORKFLOW_RUNS} SET lastSeq = lastSeq + 1, stateShared = 1
                  WHERE workflow_name = ? AND run_id = ?${gate} RETURNING lastSeq`,
          args: [workflowName, runId, ...gateArgs],
        },
        {
          sql: `INSERT INTO ${TABLE_WORKFLOW_RUN_ENTRIES} (workflow_name, run_id, seq, kind, step_id, payload)
                  SELECT workflow_name, run_id, lastSeq, 'state-draft', NULL, jsonb(?)
                  FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?${gate}`,
          args: [
            await serializeFenced(this.#client, check, () => safeStringify(payload)),
            workflowName,
            runId,
            ...gateArgs,
          ],
        },
      ];
      const [header] = await this.executeWithRetry(
        () =>
          check
            ? runFencedBatch(this.#client, check, statements)
            : withRunFence(this.#client, undefined, writer => writer.batch(statements)),
        'appendWorkflowRunStateDraft',
      );
      row = header!.rows[0];
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_STATE_DRAFT', workflowName, runId, error);
    }
    if (!row) throw new Error(`Storage v2 run ${workflowName}/${runId} is not stored`);
    return { seq: Number(row.lastSeq) };
  }

  /** Behind the write lock, so no write of the run or nested run start lands in between. */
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
    try {
      await this.executeWithRetry(
        () =>
          inWriteTransaction(this.#client, async tx => {
            const run = (
              await tx.execute({
                sql: `SELECT lastSeq, runToken, startStateSeq FROM ${TABLE_WORKFLOW_RUNS}
                  WHERE workflow_name = ? AND run_id = ?`,
                args: [workflowName, runId],
              })
            ).rows[0];
            if (!run || Number(run.lastSeq) !== expectedLastSeq) return;
            if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return;
            const entries = await tx.execute({
              sql: `SELECT seq, kind, json(payload -> '$.on') AS "on" FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
                WHERE workflow_name = ? AND run_id = ? AND kind NOT IN ('step', 'step-patch')`,
              args: [workflowName, runId],
            });
            const refs = await tx.execute({
              sql: `SELECT json(payload) AS payload FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
                WHERE kind = 'state-base' AND ${STATE_BASE_WORKFLOW_EXPR} = ? AND ${STATE_BASE_RUN_EXPR} = ?`,
              args: [workflowName, runId],
            });
            const unused = unusedStateEntries(
              entries.rows.map(entry => ({
                seq: Number(entry.seq),
                kind: entry.kind as WorkflowRunEntry['kind'],
                on: entry.on == null ? undefined : (JSON.parse(entry.on as string) as StateVersion),
              })),
              run.startStateSeq == null ? undefined : Number(run.startStateSeq),
              [
                ...refs.rows.map(ref => JSON.parse(ref.payload as string) as StateRef),
                // A protected draft counts as referenced: its child's linking write may not have landed yet.
                ...(protectDraftSeqs ?? []).map(seq => ({ seq, draft: true as const })),
              ],
            );
            if (!unused.length) return;
            await tx.execute({
              sql: `DELETE FROM ${TABLE_WORKFLOW_RUN_ENTRIES}
                WHERE workflow_name = ? AND run_id = ? AND seq IN (SELECT value FROM json_each(?))`,
              args: [workflowName, runId, JSON.stringify(unused)],
            });
          }),
        'dropUnusedStateEntries',
      );
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { workflowName, runId, error });
    }
  }

  #runOwnerStatement(runId: string): SqliteStatement {
    return {
      sql: `SELECT ${RUN_OWNER_COLUMNS} FROM ${TABLE_WORKFLOW_RUN_OWNERS} WHERE runId = ?`,
      args: [runId],
    };
  }

  #runOwnerFromResult(runId: string, result: SqliteResultSet): RunOwnershipRecord | null {
    const row = result.rows[0];
    return row ? toRunOwnershipRecord(runId, row) : null;
  }

  async #readRunOwner(q: { execute: Client['execute'] }, runId: string): Promise<RunOwnershipRecord | null> {
    return this.#runOwnerFromResult(runId, await q.execute(this.#runOwnerStatement(runId)));
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('LIBSQL', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  // Claims and renewals send the guarded write and current-owner read in one
  // write batch. SQLite applies the statements atomically without an interactive
  // transaction, so the writer lock never spans separate client requests.

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    try {
      return await this.executeWithRetry(
        () =>
          withClientWriteLock(this.#client, async () => {
            const [claimed, current] = await this.#client.batch(
              [
                {
                  // A run's first generation is the database clock, so a run
                  // claimed again after its record was pruned still gets a higher
                  // generation. INSERT ... SELECT keeps ON CONFLICT unambiguous.
                  sql: `INSERT INTO ${TABLE_WORKFLOW_RUN_OWNERS} (runId, generation, ownerId, leaseExpiresAt, updatedAt)
                    SELECT :runId, MAX(1, ${DB_NOW_MS}), :ownerId, ${DB_NOW_MS} + :leaseMs, ${DB_NOW_MS}
                    WHERE :expectedGeneration IS NULL OR :expectedGeneration = 0 OR EXISTS (SELECT 1 FROM ${TABLE_WORKFLOW_RUN_OWNERS} WHERE runId = :runId)
                    ON CONFLICT(runId) DO UPDATE SET
                      generation = ${TABLE_WORKFLOW_RUN_OWNERS}.generation + 1,
                      ownerId = excluded.ownerId,
                      leaseExpiresAt = excluded.leaseExpiresAt,
                      updatedAt = excluded.updatedAt
                    WHERE (:expectedGeneration IS NULL OR ${TABLE_WORKFLOW_RUN_OWNERS}.generation = :expectedGeneration)
                      AND (:force OR ${TABLE_WORKFLOW_RUN_OWNERS}.leaseExpiresAt IS NULL OR ${TABLE_WORKFLOW_RUN_OWNERS}.leaseExpiresAt <= ${DB_NOW_MS})`,
                  args: {
                    runId,
                    ownerId,
                    leaseMs,
                    expectedGeneration: expectedGeneration ?? null,
                    force: force === true,
                  },
                },
                this.#runOwnerStatement(runId),
              ],
              'write',
            );
            const record = this.#runOwnerFromResult(runId, current!);
            return claimed!.rowsAffected > 0 ? { acquired: true, record: record! } : { acquired: false, record };
          }),
        'claimRunOwnership',
      );
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      return await this.executeWithRetry(
        () =>
          withClientWriteLock(this.#client, async () => {
            const [renewed, current] = await this.#client.batch(
              [
                {
                  sql: `UPDATE ${TABLE_WORKFLOW_RUN_OWNERS} SET leaseExpiresAt = ${DB_NOW_MS} + ?, updatedAt = ${DB_NOW_MS}
                    WHERE runId = ? AND generation = ? AND ownerId = ? AND leaseExpiresAt IS NOT NULL`,
                  args: [leaseMs, fence.runId, fence.generation, fence.ownerId],
                },
                this.#runOwnerStatement(fence.runId),
              ],
              'write',
            );
            const record = this.#runOwnerFromResult(fence.runId, current!);
            return renewed!.rowsAffected > 0 ? { renewed: true, record: record! } : { renewed: false, record };
          }),
        'renewRunOwnership',
      );
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const released = await this.executeWithRetry(
        () =>
          withClientWriteLock(this.#client, () =>
            this.#client.execute({
              sql: `UPDATE ${TABLE_WORKFLOW_RUN_OWNERS} SET leaseExpiresAt = NULL, updatedAt = ${DB_NOW_MS}
                WHERE runId = ? AND generation = ? AND ownerId = ?`,
              args: [fence.runId, fence.generation, fence.ownerId],
            }),
          ),
        'releaseRunOwnership',
      );
      return released.rowsAffected > 0;
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await this.#readRunOwner(this.#client, runId);
    } catch (error) {
      throw this.#ownershipError('GET_RUN_OWNERSHIP', runId, error);
    }
  }

  /** Reads the records with one query per {@link RUN_OWNERSHIP_BATCH_SIZE} runs. */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const ids = [...new Set(runIds)];

    try {
      for (let start = 0; start < ids.length; start += RUN_OWNERSHIP_BATCH_SIZE) {
        const chunk = ids.slice(start, start + RUN_OWNERSHIP_BATCH_SIZE);
        const result = await this.#client.execute({
          sql: `SELECT runId, ${RUN_OWNER_COLUMNS} FROM ${TABLE_WORKFLOW_RUN_OWNERS}
            WHERE runId IN (${chunk.map(() => '?').join(', ')})`,
          args: chunk,
        });
        for (const row of result.rows) {
          records.set(String(row.runId), toRunOwnershipRecord(String(row.runId), row));
        }
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  /**
   * Delete workflow runs and run ownership rows older than their policy's `maxAge`, batched.
   * The `workflowSnapshot` policy covers both storage versions: storage v2 runs are pruned by
   * their header's last write, together with their entries.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    const targets = resolveTargets({
      policies,
      descriptor: WorkflowsLibSQL.retentionTables,
      order: ['workflowSnapshot', 'runOwnership'],
    });
    const snapshotTarget = targets.findIndex(target => target.table === TABLE_WORKFLOW_SNAPSHOT);
    if (snapshotTarget !== -1) {
      targets.splice(snapshotTarget + 1, 0, { ...targets[snapshotTarget]!, table: TABLE_WORKFLOW_RUNS });
    }
    return runPrune({
      db: this.#db,
      domain: 'workflows',
      targets,
      options,
      logger: this.logger,
      deleteBatch: (target, cutoff, limit) =>
        target.table === TABLE_WORKFLOW_RUNS ? this.#pruneRunsBatch(cutoff, limit) : undefined,
    });
  }

  /**
   * Deletes up to `limit` aged storage v2 runs in one write transaction: detaches the runs built on
   * their state, then deletes their entries and headers. Every statement selects the same runs, and
   * the transaction holds the write lock, so they agree.
   */
  async #pruneRunsBatch(cutoff: string | number, limit: number): Promise<number> {
    const doomed = `SELECT workflow_name, run_id FROM ${TABLE_WORKFLOW_RUNS}
      WHERE updatedAt < ? ORDER BY updatedAt, workflow_name, run_id LIMIT ?`;
    return this.executeWithRetry(
      () =>
        inWriteTransaction(this.#client, async tx => {
          const shared = await tx.execute({
            sql: `SELECT d.workflow_name, d.run_id FROM (${doomed}) d
              JOIN ${TABLE_WORKFLOW_RUNS} r USING (workflow_name, run_id) WHERE r.stateShared`,
            args: [cutoff, limit],
          });
          for (const run of shared.rows) {
            await this.#detachStateChildren(tx, run.workflow_name as string, run.run_id as string);
          }
          await tx.execute({
            sql: `DELETE FROM ${TABLE_WORKFLOW_RUN_ENTRIES} WHERE (workflow_name, run_id) IN (${doomed})`,
            args: [cutoff, limit],
          });
          const runs = await tx.execute({
            sql: `DELETE FROM ${TABLE_WORKFLOW_RUNS} WHERE (workflow_name, run_id) IN (${doomed})`,
            args: [cutoff, limit],
          });
          return runs.rowsAffected;
        }),
      `prune ${TABLE_WORKFLOW_RUNS}`,
    );
  }

  private async setupPragmaSettings() {
    try {
      // Enable WAL mode for better concurrency (if supported)
      try {
        await this.#client.execute('PRAGMA journal_mode = WAL;');
        this.logger.debug('LibSQL Workflows: PRAGMA journal_mode=WAL set.');
      } catch {
        this.logger.debug('LibSQL Workflows: WAL mode not supported, using default journal mode.');
      }

      // Set synchronous mode for better durability vs performance trade-off
      try {
        await this.#client.execute('PRAGMA synchronous = NORMAL;');
        this.logger.debug('LibSQL Workflows: PRAGMA synchronous=NORMAL set.');
      } catch {
        this.logger.debug('LibSQL Workflows: Failed to set synchronous mode.');
      }
    } catch (err) {
      this.logger.warn('LibSQL Workflows: Failed to set PRAGMA settings.', err);
    }
  }

  /**
   * Runs a short read for a read-merge-write cycle. Store transactions run under the client write
   * lock, so taking it here makes a raw client's read wait for them; the merge stays unlocked.
   */
  #read<T>(fn: () => Promise<T>): Promise<T> {
    return this.#gateReads ? withClientWriteLock(this.#client, fn) : fn();
  }

  /**
   * Writes `next` over a row only if its `column` still holds `previous` (and, when fenced,
   * the run is still claimed by the fence), in one statement. Returns `false` when another
   * write changed the row first; throws when the fence was lost.
   *
   * The read-merge-write cycle runs outside any transaction so the database write lock is
   * never held across client round trips (#33146); this single statement keeps the write
   * atomic and catches concurrent writers instead.
   */
  async #compareAndSwap(
    table: string,
    column: 'snapshot' | 'header',
    workflowName: string,
    runId: string,
    previous: string,
    next: string,
    check: RunFenceCheck | undefined,
    extraSet: { sql: string; args: InValue[] } = { sql: '', args: [] },
  ): Promise<boolean> {
    // `updatedAt` is taken once the lock is held, so a queued write cannot move it backward.
    const result = await withClientWriteLock(this.#client, () => {
      let statement: SqliteStatement = {
        sql: `UPDATE ${table} SET ${column} = jsonb(?), updatedAt = ?${extraSet.sql} WHERE workflow_name = ? AND run_id = ? AND json(${column}) = ?`,
        args: [next, new Date().toISOString(), ...extraSet.args, workflowName, runId, previous],
      };
      if (check) statement = gateOnRunFence(statement, check);
      return this.#client.execute(statement);
    });
    if (result.rowsAffected > 0) return true;
    if (check) await this.#read(() => assertRunFence(this.#client, check));
    return false;
  }

  async updateWorkflowResults({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    state,
    fence: explicitFence,
    startGuard,
    completionGuard,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext: Record<string, any>;
    state?: Record<string, any>;
    fence?: RunFence;
    startGuard?: WorkflowStepStartGuard;
    completionGuard?: WorkflowStepCompletionGuard;
  }): Promise<Record<string, StepResult<any, any, any, any>>> {
    const check = this.#runFenceCheck(explicitFence, runId, 'updateWorkflowResults');
    return this.executeWithRetry(async () => {
      for (let attempt = 0; attempt < MAX_SNAPSHOT_WRITE_ATTEMPTS; attempt++) {
        if (check) await this.#read(() => assertRunFence(this.#client, check));
        const existing = await this.#read(() =>
          this.#client.execute({
            sql: `SELECT json(snapshot) as snapshot FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
            args: [workflowName, runId],
          }),
        );

        if (!existing.rows?.[0]) {
          const v2 = await this.#read(() =>
            this.#client.execute({
              sql: `SELECT 1 FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
              args: [workflowName, runId],
            }),
          );
          if (v2.rows.length > 0) {
            throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${runId})`);
          }
          assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
          return {};
        }

        const previous = existing.rows[0].snapshot as string;
        const snapshot: WorkflowRunState = JSON.parse(previous);
        assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });

        if (completionGuard?.pruneOnly) {
          snapshot.context[stepId] = continuedResult(snapshot.context[stepId], result);
        } else {
          // Merge the new step result using element-wise array merging
          // (critical for concurrent foreach iteration results)
          mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
        }
        const retired = retiredPreviousStep(snapshot.context, stepId, startGuard);
        if (retired) snapshot.context[retired[0]] = retired[1];

        if (
          await this.#compareAndSwap(
            TABLE_WORKFLOW_SNAPSHOT,
            'snapshot',
            workflowName,
            runId,
            previous,
            safeStringify(snapshot),
            check,
          )
        ) {
          return snapshot.context;
        }
      }
      throw new Error(`updateWorkflowResults kept conflicting with concurrent writes (run ${runId})`);
    }, 'updateWorkflowResults');
  }

  async updateWorkflowState({
    workflowName,
    runId,
    opts,
    fence: explicitFence,
    storageVersion,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
    storageVersion?: 1 | 2;
  }): Promise<WorkflowRunState | undefined> {
    const check = this.#runFenceCheck(explicitFence, runId, 'updateWorkflowState');
    const { expectedStatus, ...patch } = opts;
    // Set once a v2 header write commits. The returned run is read after the retried section, so a
    // lock error on that read can't re-run a write that already committed.
    let committedV2 = false;
    const result = await this.executeWithRetry(async () => {
      for (let attempt = 0; attempt < MAX_SNAPSHOT_WRITE_ATTEMPTS; attempt++) {
        if (check) await this.#read(() => assertRunFence(this.#client, check));

        if (storageVersion !== 1) {
          const run = await this.#read(() =>
            this.#client.execute({
              sql: `SELECT json(header) AS header FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
              args: [workflowName, runId],
            }),
          );
          const row = run.rows[0];
          if (row) {
            const previous = row.header as string;
            const current: WorkflowRunHeader = JSON.parse(previous);
            if (!matchesExpectedWorkflowStatus(current.status, expectedStatus)) return undefined;
            const header = { ...current, ...patch };
            const written = await this.#compareAndSwap(
              TABLE_WORKFLOW_RUNS,
              'header',
              workflowName,
              runId,
              previous,
              safeStringify(header),
              check,
              { sql: ', status = ?', args: [header.status] },
            );
            if (!written) continue;
            committedV2 = true;
            return undefined;
          }
          if (storageVersion === 2) return undefined;
        }

        const existing = await this.#read(() =>
          this.#client.execute({
            sql: `SELECT json(snapshot) as snapshot FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
            args: [workflowName, runId],
          }),
        );
        if (!existing.rows?.[0]) return undefined;

        const previous = existing.rows[0].snapshot as string;
        const snapshot = JSON.parse(previous);
        if (!snapshot || !snapshot?.context) {
          throw new Error(`Snapshot not found for runId ${runId}`);
        }
        if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) return undefined;

        const updatedSnapshot = { ...snapshot, ...patch };
        if (
          await this.#compareAndSwap(
            TABLE_WORKFLOW_SNAPSHOT,
            'snapshot',
            workflowName,
            runId,
            previous,
            safeStringify(updatedSnapshot),
            check,
          )
        ) {
          return updatedSnapshot;
        }
      }
      throw new Error(`updateWorkflowState kept conflicting with concurrent writes (run ${runId})`);
    }, 'updateWorkflowState');
    return committedV2 ? this.#readStoredRun(workflowName, runId) : result;
  }

  /**
   * Reads a storage v2 run back after a committed write, in one read transaction so its header,
   * entries and inherited state all come from the same stored state. `undefined` if the run was
   * deleted since.
   */
  #readStoredRun(workflowName: string, runId: string): Promise<WorkflowRunState | undefined> {
    return this.#read(async () => {
      const tx = await this.#client.transaction('read');
      try {
        const stored = await tx.execute({
          sql: `SELECT json(r.header) AS header, ${entriesSql('r')} AS entries
            FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
          args: [workflowName, runId],
        });
        const row = stored.rows[0];
        if (!row) return undefined;
        return await this.#materializeRun(tx, row.header as string, row.entries as string);
      } finally {
        tx.close();
      }
    });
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
    expectedLastTriggerEventId,
    requireStoredRun,
  }: {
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
  }): Promise<boolean> {
    const now = new Date();
    const createdAtValue = (createdAt ?? now).toISOString();
    const updatedAtValue = (updatedAt ?? now).toISOString();

    this.logger.debug('Persisting workflow snapshot', { workflowName, runId });

    // Upsert keyed on (workflow_name, run_id) so re-persisting an existing run preserves the
    // original createdAt and only advances updatedAt. The generic INSERT OR REPLACE helper
    // would rewrite the whole row, resetting createdAt on every step persist. This mirrors
    // updateWorkflowResults above and the pg/mysql/mongodb stores.
    // The status guard sits on the upsert itself, so it is checked and applied in one
    // statement and a concurrent status change can't land between the check and the write.
    const expected =
      expectedStatus === undefined ? [] : Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    // An explicit empty list matches no status, so an existing row is never overwritten.
    const conditions: string[] = [];
    const guardArgs: (string | null)[] = [...expected];
    if (expectedStatus !== undefined) {
      conditions.push(
        expected.length
          ? `json_extract(${TABLE_WORKFLOW_SNAPSHOT}.snapshot, '$.status') IN (${expected.map(() => '?').join(', ')})`
          : '0',
      );
    }
    if (expectedLastTriggerEventId !== undefined) {
      conditions.push(`json_extract(${TABLE_WORKFLOW_SNAPSHOT}.snapshot, '$.appliedTriggerEventIds[#-1]') IS ?`);
      guardArgs.push(expectedLastTriggerEventId);
    }
    const guard = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    // Only an update of the stored row, so a run deleted first isn't created again. One statement,
    // so no delete lands between the check and the write.
    const stored = requireStoredRun
      ? {
          sql: `EXISTS (SELECT 1 FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?)`,
          args: [workflowName, runId],
        }
      : undefined;
    const check = this.#runFenceCheck(fence, runId, 'persistWorkflowSnapshot');
    const row = await serializeFenced(this.#client, check, () => [
      workflowName,
      runId,
      resourceId ?? null,
      safeStringify(snapshot),
      createdAtValue,
      updatedAtValue,
    ]);
    // `INSERT ... SELECT` needs its WHERE before `ON CONFLICT`, which the fence gate supplies.
    const upsert = (
      rows: string,
    ) => `INSERT INTO ${TABLE_WORKFLOW_SNAPSHOT} (workflow_name, run_id, resourceId, snapshot, createdAt, updatedAt)
                ${rows}
                ON CONFLICT(workflow_name, run_id)
                DO UPDATE SET resourceId = COALESCE(excluded.resourceId, ${TABLE_WORKFLOW_SNAPSHOT}.resourceId), snapshot = excluded.snapshot, updatedAt = excluded.updatedAt${guard}`;
    const result = await this.executeWithRetry(async () => {
      if (!check) {
        const rows = stored ? `SELECT ?, ?, ?, jsonb(?), ?, ? WHERE ${stored.sql}` : 'VALUES (?, ?, ?, jsonb(?), ?, ?)';
        return withRunFence(this.#client, undefined, writer =>
          writer.execute({ sql: upsert(rows), args: [...row, ...(stored?.args ?? []), ...guardArgs] }),
        );
      }
      // Rows affected stays 0 both when the fence refuses and when the status guard does; the
      // batch's fence read tells them apart.
      const [written] = await runFencedBatch(this.#client, check, [
        {
          sql: upsert(
            `SELECT ?, ?, ?, jsonb(?), ?, ? WHERE ${runFenceCondition(check)}${stored ? ` AND ${stored.sql}` : ''}`,
          ),
          args: [...row, ...runFenceArgs(check), ...(stored?.args ?? []), ...guardArgs],
        },
      ]);
      return written!;
    }, 'persistWorkflowSnapshot');
    return result.rowsAffected > 0;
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
    if (storageVersion === 2) {
      return (await this.loadWorkflowRunHeader({ workflowName, runId }))?.header.status ?? null;
    }
    if (storageVersion === 1) {
      const v1 = await this.#client.execute({
        sql: `SELECT json_extract(snapshot, '$.status') AS status FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
        args: [workflowName, runId],
      });
      return (v1.rows?.[0]?.status ?? null) as WorkflowRunStatus | null;
    }
    // A storage v2 run's header first, then a v1 snapshot, as `loadWorkflowSnapshot` looks.
    const result = await this.#client.execute({
      sql: `SELECT COALESCE(
          (SELECT status FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?),
          (SELECT json_extract(snapshot, '$.status') FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?)
        ) AS status`,
      args: [workflowName, runId, workflowName, runId],
    });
    const status = result.rows?.[0]?.status;
    return (status ?? null) as WorkflowRunStatus | null;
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
    this.logger.debug('Loading workflow snapshot', { workflowName, runId });
    if (storageVersion !== 1) {
      // One statement, so the header and entries come from the same snapshot of the database.
      const result = await this.#client.execute({
        sql: `SELECT json(r.header) AS header, ${entriesSql('r')} AS entries
          FROM ${TABLE_WORKFLOW_RUNS} r WHERE r.workflow_name = ? AND r.run_id = ?`,
        args: [workflowName, runId],
      });
      const row = result.rows[0];
      if (row) return this.#materializeRun(this.#client, row.header as string, row.entries as string);
      if (storageVersion === 2) return null;
    }
    const d = await this.#db.select<{ snapshot: WorkflowRunState }>({
      tableName: TABLE_WORKFLOW_SNAPSHOT,
      keys: { workflow_name: workflowName, run_id: runId },
    });

    return d ? d.snapshot : null;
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
    const conditions: string[] = [];
    const args: (string | number)[] = [];

    if (runId) {
      conditions.push('run_id = ?');
      args.push(runId);
    }

    if (workflowName) {
      conditions.push('workflow_name = ?');
      args.push(workflowName);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    try {
      const result = await this.#client.execute({
        sql: this.#runsSql({
          v1Where: storageVersion === 2 ? null : whereClause,
          v2Where: storageVersion === 1 ? null : whereClause,
          page: 'LIMIT 1',
        }),
        args: [...(storageVersion === 2 ? [] : args), ...(storageVersion === 1 ? [] : args)],
      });

      if (!result.rows?.[0]) {
        return null;
      }

      return await this.#parseRun(result.rows[0]);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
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
    const check = this.#runFenceCheck(fence, runId, 'deleteWorkflowRunById');
    const guarded = expectedStatus !== undefined || expectedGuardedOnlySnapshotId !== undefined;
    const matches = (record: Record<string, unknown>) =>
      (expectedStatus === undefined ||
        matchesExpectedWorkflowStatus(record.status as WorkflowRunStatus, expectedStatus)) &&
      (expectedGuardedOnlySnapshotId === undefined || record.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
    return this.executeWithRetry(async () => {
      try {
        if (storageVersion === 1 && !guarded) {
          const del = {
            sql: `DELETE FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
            args: [workflowName, runId],
          };
          if (check) await runFencedBatch(this.#client, check, [gateOnRunFence(del, check)]);
          else await withRunFence(this.#client, undefined, writer => writer.execute(del));
          return;
        }
        // Detaches the runs built on its state first, while its entries are still there to read.
        // The write lock covers the guard checks too, so the record checked is the one deleted.
        await inWriteTransaction(this.#client, async tx => {
          if (check) await assertRunFence(tx, check);
          if (guarded && storageVersion !== 2) {
            const { rows } = await tx.execute({
              sql: `SELECT json_extract(snapshot, '$.status') AS status, json_extract(snapshot, '$.guardedOnlySnapshotId') AS guardedOnlySnapshotId FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
              args: [workflowName, runId],
            });
            if (rows[0] && !matches(rows[0])) return;
            if (storageVersion === 1) {
              await tx.execute({
                sql: `DELETE FROM ${TABLE_WORKFLOW_SNAPSHOT} WHERE workflow_name = ? AND run_id = ?`,
                args: [workflowName, runId],
              });
              return;
            }
          }
          const run = await tx.execute({
            sql: `SELECT stateShared, status, json_extract(header, '$.guardedOnlySnapshotId') AS guardedOnlySnapshotId FROM ${TABLE_WORKFLOW_RUNS} WHERE workflow_name = ? AND run_id = ?`,
            args: [workflowName, runId],
          });
          if (guarded && run.rows[0] && !matches(run.rows[0])) return;
          if (Number(run.rows[0]?.stateShared)) await this.#detachStateChildren(tx, workflowName, runId);
          for (const table of [
            TABLE_WORKFLOW_RUNS,
            TABLE_WORKFLOW_RUN_ENTRIES,
            ...(storageVersion === 2 ? [] : [TABLE_WORKFLOW_SNAPSHOT]),
          ]) {
            await tx.execute({
              sql: `DELETE FROM ${table} WHERE workflow_name = ? AND run_id = ?`,
              args: [workflowName, runId],
            });
          }
        });
      } catch (error) {
        if (isRunFenceConflictError(error)) throw error;
        throw new MastraError(
          {
            id: createStorageErrorId('LIBSQL', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            details: { runId, workflowName },
          },
          error,
        );
      }
    }, 'deleteWorkflowRunById');
  }

  async listWorkflowRuns({
    workflowName,
    fromDate,
    toDate,
    page,
    perPage,
    resourceId,
    threadId,
    status,
    summary,
  }: StorageListWorkflowRunsInput = {}): Promise<WorkflowRuns> {
    try {
      // v1 rows filter on their snapshot JSON, storage v2 runs on their header columns.
      const conditions: string[] = [];
      const args: InValue[] = [];
      const v2Conditions: string[] = [];
      const v2Args: InValue[] = [];

      if (workflowName) {
        conditions.push('workflow_name = ?');
        args.push(workflowName);
        v2Conditions.push('workflow_name = ?');
        v2Args.push(workflowName);
      }

      if (status) {
        conditions.push("json_extract(snapshot, '$.status') = ?");
        args.push(status);
        v2Conditions.push('status = ?');
        v2Args.push(status);
      }

      if (fromDate) {
        conditions.push('createdAt >= ?');
        args.push(fromDate.toISOString());
        v2Conditions.push('createdAt >= ?');
        v2Args.push(fromDate.toISOString());
      }

      if (toDate) {
        conditions.push('createdAt <= ?');
        args.push(toDate.toISOString());
        v2Conditions.push('createdAt <= ?');
        v2Args.push(toDate.toISOString());
      }

      if (resourceId) {
        const hasResourceId = await this.#db.hasColumn(TABLE_WORKFLOW_SNAPSHOT, 'resourceId');
        if (hasResourceId) {
          conditions.push('resourceId = ?');
          args.push(resourceId);
        } else {
          this.logger.warn(`[${TABLE_WORKFLOW_SNAPSHOT}] resourceId column not found. Skipping resourceId filter.`);
        }
        v2Conditions.push('resourceId = ?');
        v2Args.push(resourceId);
      }

      if (threadId) {
        // The thread id lives inside the snapshot JSON, in one of two layouts. This mirrors
        // the canonical extraction in `@mastra/core` (`getSnapshotMemoryInfo`) and must stay
        // in lockstep with it — otherwise rows the caller would match get wrongly excluded:
        // 1. agentic-loop: under a dynamic suspended-step key, hence the json_each() scan
        // 2. durable loop: under the serialized workflow input at a fixed path
        conditions.push(
          `(EXISTS (SELECT 1 FROM json_each(snapshot, '$.context') AS je WHERE json_extract(je.value, '$.status') = 'suspended' AND json_extract(je.value, '$.suspendPayload.__streamState.messageList.memoryInfo.threadId') = ?) OR json_extract(snapshot, '$.context.input.messageListState.memoryInfo.threadId') = ?)`,
        );
        args.push(threadId, threadId);
        // Storage v2 runs store the same extraction, taken when they were written.
        v2Conditions.push('threadId = ?');
        v2Args.push(threadId);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const v2WhereClause = v2Conditions.length > 0 ? `WHERE ${v2Conditions.join(' AND ')}` : '';

      let total = 0;
      // Only get total count when using pagination
      const usePagination = typeof perPage === 'number' && typeof page === 'number';
      if (usePagination) {
        const countResult = await this.#client.execute({
          sql: `SELECT (SELECT COUNT(*) FROM ${TABLE_WORKFLOW_SNAPSHOT} ${whereClause})
            + (SELECT COUNT(*) FROM ${TABLE_WORKFLOW_RUNS} ${v2WhereClause}) AS count`,
          args: [...args, ...v2Args],
        });
        total = Number(countResult.rows?.[0]?.count ?? 0);
      }

      // Get results
      const normalizedPerPage = usePagination ? normalizePerPage(perPage, Number.MAX_SAFE_INTEGER) : 0;
      const offset = usePagination ? page! * normalizedPerPage : 0;
      const result = await this.#client.execute({
        sql: this.#runsSql({
          v1Where: whereClause,
          v2Where: v2WhereClause,
          summary,
          page: usePagination ? 'LIMIT ? OFFSET ?' : '',
        }),
        args: [...args, ...v2Args, ...(usePagination ? [normalizedPerPage, offset] : [])],
      });

      const runs = await Promise.all((result.rows || []).map(row => this.#parseRun(row)));

      // Use runs.length as total when not paginating
      return { runs, total: total || runs.length };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('LIBSQL', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
  }
}
