import {
  applyStateColumnsWrite,
  latestStepResults,
  materializeState,
  materializeWorkflowRun,
  matchesExpectedWorkflowStatus,
  stateBaseOf,
  stateColumnsWrite,
  summarizeStepResult,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUNS,
  unusedStateEntries,
} from '@mastra/core/storage';
import type {
  StatePatchOp,
  StateRef,
  StateVersion,
  StepResultSummary,
  StoredStateColumns,
  StoredWorkflowRunHeader,
  TABLE_NAMES,
  UpdateWorkflowStateOptions,
  WorkflowRunEntry,
  WorkflowRunHeader,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import type { RowDataPacket } from 'mysql2/promise';
import type { Queryable } from '../../db/run-fencing';
import { formatTableName, transformToSqlValue } from '../utils';

/**
 * Storage v2 runs: one header row per run in `mastra_workflow_runs`, and one row per step result or
 * state entry in `mastra_workflow_run_entries`.
 *
 * Every write locks the run's header row first, which serializes the writes to one run, and numbers
 * its entries from the header's `lastSeq`. JSON is stored as text and only read here: MySQL's JSON
 * type reorders keys. What a query filters or decides on is therefore a column of its own.
 */
export const RUNS = formatTableName(TABLE_WORKFLOW_RUNS as TABLE_NAMES);
export const ENTRIES = formatTableName(TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES);

/** `resourceId`, `threadId` and `step_id` have no length limit, so their indexes hold a prefix. */
export const RUN_JOURNAL_TABLES: Record<string, string> = {
  // `summary` is what a summary listing returns of the header.
  [TABLE_WORKFLOW_RUNS]: `CREATE TABLE IF NOT EXISTS ${RUNS} (
  workflow_name VARCHAR(191) NOT NULL,
  run_id VARCHAR(191) NOT NULL,
  resourceId TEXT NULL,
  threadId TEXT NULL,
  status VARCHAR(32) NOT NULL,
  header LONGTEXT NOT NULL,
  summary LONGTEXT NOT NULL,
  lastSeq INT NOT NULL,
  startStateSeq INT NOT NULL,
  stateShared TINYINT(1) NOT NULL DEFAULT 0,
  stateSeq INT NOT NULL,
  statePatchCount INT NOT NULL,
  statePatchBytes BIGINT NOT NULL,
  stateBytes BIGINT NULL,
  runToken CHAR(36) NOT NULL,
  createdAt DATETIME(6) NOT NULL,
  updatedAt DATETIME(6) NOT NULL,
  PRIMARY KEY (workflow_name, run_id),
  KEY mastra_workflow_runs_name_createdat_idx (workflow_name, createdAt),
  KEY mastra_workflow_runs_name_status_createdat_idx (workflow_name, status, createdAt),
  KEY mastra_workflow_runs_status_createdat_idx (status, createdAt),
  KEY mastra_workflow_runs_resourceid_createdat_idx (resourceId(191), createdAt),
  KEY mastra_workflow_runs_threadid_idx (threadId(191))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`,
  // `payload` is NULL for an undefined value and the text `null` for a JSON null. `summary` is set for
  // successful steps. `continued` marks the result `metadata.__continuationStarted` when it is read.
  // `base_workflow` and `base_run` are the run a `state-base` entry names, `draft_on` the version a
  // `state-draft` entry is on.
  [TABLE_WORKFLOW_RUN_ENTRIES]: `CREATE TABLE IF NOT EXISTS ${ENTRIES} (
  workflow_name VARCHAR(191) NOT NULL,
  run_id VARCHAR(191) NOT NULL,
  seq INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  step_id TEXT NULL,
  first_seq INT NULL,
  payload LONGTEXT NULL,
  summary LONGTEXT NULL,
  continued TINYINT(1) NOT NULL DEFAULT 0,
  base_workflow VARCHAR(191) NULL,
  base_run VARCHAR(191) NULL,
  draft_on VARCHAR(64) NULL,
  PRIMARY KEY (workflow_name, run_id, seq),
  KEY mastra_workflow_run_entries_step_idx (workflow_name, run_id, kind, step_id(191), seq),
  KEY mastra_workflow_run_entries_state_base_idx (base_workflow, base_run)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`,
};

export type RunKey = { workflowName: string; runId: string };
type AnyStepResult = StepResult<any, any, any, any>;

/** An entry to write. `copyOf` is the stored entry of the step to write again, marked continued. */
export type EntryInput = {
  kind: WorkflowRunEntry['kind'];
  stepId?: string;
  payload?: unknown;
  copyOf?: number;
};

/** The state fields of a write. */
export type StateWrite = { state?: Record<string, any>; stateBase?: StateRef; statePatch?: StatePatchOp[] };

/** Rows and characters per insert, keeping each statement well under `max_allowed_packet`. */
const INSERT_BATCH_ROWS = 100;
const INSERT_BATCH_CHARS = 4_000_000;

/** The largest `seq` its INT column holds. */
const MAX_SEQ = 2 ** 31 - 1;

const ENTRY_COLUMNS = 'e.seq, e.kind, e.step_id, e.first_seq, e.continued, e.payload';
const STATE_COLUMNS = 'stateSeq, statePatchCount, statePatchBytes, stateBytes';
const RUN_COLUMNS = `lastSeq, startStateSeq, stateShared, runToken, status, ${STATE_COLUMNS}`;
const OF_RUN = 'workflow_name = ? AND run_id = ?';

const placeholders = (values: unknown[]) => values.map(() => '?').join(', ');

/**
 * The entries a write adds: one per step, in order, then one per step patch, then the state or state
 * base (a checkpoint with neither starts the state over at `{}`), then the state patch unless a full
 * state was given.
 */
export function journalEntries(
  steps: Record<string, AnyStepResult>,
  { state, stateBase, statePatch }: StateWrite,
  checkpoint: boolean,
  stepPatches: Record<string, StatePatchOp[]> = {},
): EntryInput[] {
  const entries: EntryInput[] = Object.entries(steps).map(([stepId, payload]) => ({ kind: 'step', stepId, payload }));
  for (const [stepId, payload] of Object.entries(stepPatches)) entries.push({ kind: 'step-patch', stepId, payload });
  if (state !== undefined) entries.push({ kind: 'state', payload: state });
  else if (stateBase !== undefined) entries.push({ kind: 'state-base', payload: stateBase });
  else if (checkpoint) entries.push({ kind: 'state', payload: {} });
  if (state === undefined && statePatch !== undefined) entries.push({ kind: 'state-patch', payload: statePatch });
  return entries;
}

/** `result` marked so the continuation it started doesn't start again. */
function markContinued(result: any): any {
  const metadata = result?.metadata;
  return {
    ...result,
    metadata: { ...(typeof metadata === 'object' ? metadata : undefined), __continuationStarted: true },
  };
}

/** Entry rows, in any order, as entries in `seq` order. An undefined payload reads back as undefined. */
function toEntries(rows: RowDataPacket[]): WorkflowRunEntry[] {
  return rows
    .map((row): WorkflowRunEntry => {
      const payload = row.payload === null ? undefined : JSON.parse(row.payload);
      const seq = Number(row.seq);
      switch (row.kind as WorkflowRunEntry['kind']) {
        case 'step':
          return {
            seq,
            kind: 'step',
            stepId: row.step_id,
            result: Number(row.continued) ? markContinued(payload) : payload,
            ...(row.first_seq !== null && { firstSeq: Number(row.first_seq) }),
          };
        case 'step-patch':
          return { seq, kind: 'step-patch', stepId: row.step_id, ops: payload };
        case 'state':
          return { seq, kind: 'state', state: payload };
        case 'state-patch':
          return { seq, kind: 'state-patch', ops: payload };
        case 'state-base':
          return { seq, kind: 'state-base', base: payload };
        case 'state-draft':
          return { seq, kind: 'state-draft', ...payload };
      }
    })
    .sort((a, b) => a.seq - b.seq);
}

/** A stored run's columns, with its header when it was read. */
export type StoredRun = StoredStateColumns & {
  lastSeq: number;
  startStateSeq: number;
  stateShared: boolean;
  runToken: string;
  status: WorkflowRunStatus;
  header?: WorkflowRunHeader;
};

function toStoredRun(row: RowDataPacket): StoredRun {
  return {
    lastSeq: Number(row.lastSeq),
    startStateSeq: Number(row.startStateSeq),
    stateShared: Number(row.stateShared) === 1,
    runToken: row.runToken,
    status: row.status,
    stateSeq: Number(row.stateSeq),
    statePatchCount: Number(row.statePatchCount),
    statePatchBytes: Number(row.statePatchBytes),
    stateBytes: row.stateBytes === null ? null : Number(row.stateBytes),
    ...(row.header !== undefined && { header: JSON.parse(row.header) }),
  };
}

export function stateColumnsOf(run: StoredStateColumns): StoredStateColumns {
  const { stateSeq, statePatchCount, statePatchBytes, stateBytes } = run;
  return { stateSeq, statePatchCount, statePatchBytes, stateBytes };
}

/** What the header loads return of a run row that was read with its header. */
function toStoredHeader(row: RowDataPacket): StoredWorkflowRunHeader {
  const { stateShared: _stateShared, status: _status, header, ...run } = toStoredRun(row);
  return { header: header!, ...run };
}

/** Locks the run's header row until the transaction ends. Null when the run isn't stored. */
export async function lockRun(q: Queryable, key: RunKey, withHeader: boolean): Promise<StoredRun | null> {
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${RUN_COLUMNS}${withHeader ? ', header' : ''} FROM ${RUNS} WHERE ${OF_RUN} FOR UPDATE`,
    [key.workflowName, key.runId],
  );
  return rows[0] ? toStoredRun(rows[0]) : null;
}

export async function readHeader(q: Queryable, key: RunKey): Promise<StoredWorkflowRunHeader | null> {
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${RUN_COLUMNS}, header, resourceId FROM ${RUNS} WHERE ${OF_RUN}`,
    [key.workflowName, key.runId],
  );
  const row = rows[0];
  return row ? { ...toStoredHeader(row), ...(row.resourceId !== null && { resourceId: row.resourceId }) } : null;
}

/** What a summary listing returns of a header: its status, timestamp and parent run. */
function headerSummary({ status, timestamp, parentWorkflow }: WorkflowRunHeader): string {
  const { workflowId, runId } = parentWorkflow ?? {};
  const hasParent = typeof workflowId === 'string' && typeof runId === 'string' && workflowId && runId;
  return JSON.stringify({ status, timestamp, ...(hasParent && { parentWorkflow: { workflowId, runId } }) });
}

/**
 * Adds `entries` to a run whose header row the caller locked (`stored`), or creates the run when
 * `stored` is null. Losing the race to create it fails with a duplicate key, so the caller's
 * transaction must repeat on one. Returns the run as stored after the write.
 */
export async function writeRun(
  q: Queryable,
  key: RunKey,
  stored: StoredRun | null,
  write: {
    entries: EntryInput[];
    /** The write's state fields. Omit them when it writes no state. */
    state?: StateWrite;
    /** Replaces the run's steps, and its state unless another run builds on it. */
    checkpoint?: boolean;
    header?: WorkflowRunHeader;
    /** With a whole new header. A missing resource id keeps the stored one. */
    owner?: { resourceId?: string; threadId?: string };
    startStateSeq?: number;
    shareState?: boolean;
    /** Leave `updatedAt` alone. */
    untouched?: boolean;
  },
): Promise<StoredRun> {
  const { entries, checkpoint = false, header, owner } = write;
  const lastSeq = (stored?.lastSeq ?? 0) + entries.length;
  const next: StoredRun = {
    ...applyStateColumnsWrite(stored ?? undefined, stateColumnsWrite(write.state ?? {}, checkpoint), lastSeq),
    lastSeq,
    startStateSeq: checkpoint ? lastSeq : (write.startStateSeq ?? stored?.startStateSeq ?? 0),
    stateShared: write.shareState || (stored?.stateShared ?? false),
    runToken: stored?.runToken ?? globalThis.crypto.randomUUID(),
    status: header?.status ?? stored!.status,
  };
  const now = transformToSqlValue(new Date());
  const columns: Record<string, unknown> = {
    lastSeq,
    startStateSeq: next.startStateSeq,
    stateShared: next.stateShared ? 1 : 0,
    ...stateColumnsOf(next),
    ...(header && { status: header.status, header: JSON.stringify(header), summary: headerSummary(header) }),
    ...(owner && { threadId: owner.threadId ?? null }),
    ...(owner?.resourceId !== undefined && { resourceId: owner.resourceId }),
    ...(!write.untouched && { updatedAt: now }),
  };
  if (stored) {
    const assignments = Object.keys(columns).map(column => `${column} = ?`);
    await q.execute(`UPDATE ${RUNS} SET ${assignments.join(', ')} WHERE ${OF_RUN}`, [
      ...(Object.values(columns) as any[]),
      key.workflowName,
      key.runId,
    ]);
  } else {
    const row = { workflow_name: key.workflowName, run_id: key.runId, runToken: next.runToken, createdAt: now };
    const values = { ...row, ...columns } as Record<string, any>;
    await q.execute(
      `INSERT INTO ${RUNS} (${Object.keys(values).join(', ')}) VALUES (${placeholders(Object.keys(values))})`,
      Object.values(values),
    );
  }
  if (checkpoint && stored) {
    const kept = next.stateShared ? ` AND kind IN ('step', 'step-patch')` : '';
    await q.execute(`DELETE FROM ${ENTRIES} WHERE ${OF_RUN}${kept}`, [key.workflowName, key.runId]);
  }
  await insertEntries(q, key, lastSeq - entries.length + 1, entries, !!stored && !checkpoint);
  return next;
}

/**
 * Patches the header of a run that the caller locked and read with its header, when its status is the
 * expected one. Returns the header as patched, or undefined when it wasn't.
 */
export async function patchHeader(
  q: Queryable,
  key: RunKey,
  run: StoredRun,
  { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
): Promise<WorkflowRunHeader | undefined> {
  if (!matchesExpectedWorkflowStatus(run.status, expectedStatus)) return undefined;
  const header: WorkflowRunHeader = { ...run.header!, ...patch };
  await writeRun(q, key, run, { entries: [], header });
  return header;
}

/**
 * Inserts entries numbered from `fromSeq`. With `replaceSteps`, a `step` entry takes the place of the
 * step's earlier entries and step patches: it keeps their first position, and they are deleted.
 */
async function insertEntries(
  q: Queryable,
  key: RunKey,
  fromSeq: number,
  entries: EntryInput[],
  replaceSteps: boolean,
): Promise<void> {
  const ofRun = [key.workflowName, key.runId];
  const stepIds = replaceSteps ? entries.flatMap(entry => (entry.kind === 'step' ? [entry.stepId!] : [])) : [];
  const firstSeqs = new Map<string, number>();
  if (stepIds.length) {
    const [rows] = await q.execute<RowDataPacket[]>(
      `SELECT step_id, first_seq, seq FROM ${ENTRIES} WHERE ${OF_RUN} AND kind = 'step' AND step_id IN (${placeholders(stepIds)})`,
      [...ofRun, ...stepIds],
    );
    for (const row of rows) {
      const firstSeq = Number(row.first_seq ?? row.seq);
      firstSeqs.set(row.step_id, Math.min(firstSeq, firstSeqs.get(row.step_id) ?? Infinity));
    }
  }

  let batch: unknown[][] = [];
  let chars = 0;
  const flush = async () => {
    if (!batch.length) return;
    await q.execute(
      `INSERT INTO ${ENTRIES} (workflow_name, run_id, seq, kind, step_id, first_seq, payload, summary, base_workflow, base_run, draft_on)
       VALUES ${batch.map(row => `(${placeholders(row)})`).join(', ')}`,
      batch.flat() as any[],
    );
    batch = [];
    chars = 0;
  };
  for (const [index, { kind, stepId, payload, copyOf }] of entries.entries()) {
    const seq = fromSeq + index;
    const firstSeq = (stepId !== undefined && kind === 'step' && firstSeqs.get(stepId)) || null;
    if (copyOf !== undefined) {
      await q.execute(
        `INSERT INTO ${ENTRIES} (workflow_name, run_id, seq, kind, step_id, first_seq, payload, summary, continued)
         SELECT workflow_name, run_id, ?, kind, step_id, ?, payload, summary, 1 FROM ${ENTRIES} WHERE ${OF_RUN} AND seq = ?`,
        [seq, firstSeq, ...ofRun, copyOf],
      );
      continue;
    }
    // Undefined when the payload has no JSON form, which is stored as NULL.
    const json = JSON.stringify(payload) as string | undefined;
    const succeeded = kind === 'step' && (payload as AnyStepResult | undefined)?.status === 'success';
    const base = kind === 'state-base' ? (payload as StateRef) : undefined;
    const on = kind === 'state-draft' ? (payload as { on?: StateVersion }).on : undefined;
    if (chars + (json?.length ?? 0) > INSERT_BATCH_CHARS) await flush();
    batch.push([
      ...ofRun,
      seq,
      kind,
      stepId ?? null,
      firstSeq,
      json ?? null,
      succeeded ? JSON.stringify(summarizeStepResult(payload as StepResultSummary)) : null,
      base?.workflowName ?? null,
      base?.runId ?? null,
      on ? JSON.stringify(on) : null,
    ]);
    chars += json?.length ?? 0;
    if (batch.length === INSERT_BATCH_ROWS) await flush();
  }
  await flush();

  if (firstSeqs.size) {
    await q.execute(
      `DELETE FROM ${ENTRIES} WHERE ${OF_RUN} AND kind IN ('step', 'step-patch') AND step_id IN (${placeholders(stepIds)}) AND seq < ?`,
      [...ofRun, ...stepIds, fromSeq],
    );
  }
}

/**
 * How a read of state entries stays consistent with a delete of the run they build on, which first
 * replaces the `state-base` entries that name it. `snapshot`: the caller's transaction reads one
 * snapshot of the database. `lock`: the caller is in a write transaction, so each entry is locked
 * before the run it names is read, and that run's delete waits.
 */
export type StateRead = 'snapshot' | 'lock';
const lockClause = (read: StateRead) => (read === 'lock' ? ' FOR SHARE' : '');

/** The state that a run's entries build on (`stateBaseOf`), resolved recursively. `{}` when that run isn't stored. */
async function resolveBase(
  q: Queryable,
  entries: WorkflowRunEntry[],
  at: StateVersion | undefined,
  read: StateRead,
): Promise<Record<string, any> | undefined> {
  const ref = stateBaseOf(entries, at);
  return ref && readState(q, ref, ref, read);
}

/** A run's state as of the version `at` (latest without it). `{}` when the run isn't stored. */
export async function readState(
  q: Queryable,
  { workflowName, runId }: RunKey,
  at: StateVersion | undefined,
  read: StateRead,
): Promise<Record<string, any>> {
  const upTo = at?.seq ?? MAX_SEQ;
  // The drafts a draft is on can build on any earlier version, so it reads every state entry before it.
  const from = at?.draft
    ? ''
    : ` AND e.kind <> 'state-draft' AND e.seq >= COALESCE((
        SELECT MAX(b.seq) FROM ${ENTRIES} b
        WHERE b.workflow_name = ? AND b.run_id = ? AND b.kind IN ('state', 'state-base') AND b.seq <= ?), 0)`;
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${ENTRY_COLUMNS} FROM ${ENTRIES} e
     WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind NOT IN ('step', 'step-patch') AND e.seq <= ?${from}${lockClause(read)}`,
    [workflowName, runId, upTo, ...(at?.draft ? [] : [workflowName, runId, upTo])],
  );
  const entries = toEntries(rows);
  return materializeState(entries, { at, base: await resolveBase(q, entries, at, read) });
}

/** The entries `latestStepResults` and `materializeState` take for a run's latest version. */
async function readEntries(
  q: Queryable,
  { workflowName, runId }: RunKey,
  read: StateRead,
  summary = false,
): Promise<{ entries: WorkflowRunEntry[]; summarized: Set<string> }> {
  // A step with patches after its latest entry is summarized from its patched result instead.
  const summarized = `(e.summary IS NOT NULL AND e.step_id <> 'input' AND NOT EXISTS (
      SELECT 1 FROM ${ENTRIES} p WHERE p.workflow_name = e.workflow_name AND p.run_id = e.run_id
        AND p.kind = 'step-patch' AND p.step_id = e.step_id AND p.seq > e.seq))`;
  const columns = summary
    ? `e.seq, e.kind, e.step_id, e.first_seq, e.continued, IF(${summarized}, e.summary, e.payload) AS payload, ${summarized} AS summarized`
    : ENTRY_COLUMNS;
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${columns} FROM ${ENTRIES} e
     WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind <> 'state-draft'
       AND (e.kind IN ('step', 'step-patch') OR e.seq >= COALESCE((
         SELECT MAX(b.seq) FROM ${ENTRIES} b
         WHERE b.workflow_name = ? AND b.run_id = ? AND b.kind IN ('state', 'state-base')), 0))${lockClause(read)}`,
    [workflowName, runId, workflowName, runId],
  );
  return {
    entries: toEntries(rows),
    summarized: new Set(rows.filter(row => Number(row.summarized)).map(row => row.step_id as string)),
  };
}

/** Rebuilds a run's `WorkflowRunState` from its header and entries. */
export async function readRunState(
  q: Queryable,
  key: RunKey,
  header: WorkflowRunHeader,
  read: StateRead,
): Promise<WorkflowRunState> {
  const { entries } = await readEntries(q, key, read);
  return materializeWorkflowRun(header, entries, await resolveBase(q, entries, undefined, read));
}

/** The state and latest step results of a run, for `loadWorkflowRun`. */
export async function readRun(q: Queryable, key: RunKey, summary: boolean) {
  const { entries, summarized } = await readEntries(q, key, 'snapshot', summary);
  const steps: Record<string, AnyStepResult | StepResultSummary> = {};
  const summarizedStepIds: string[] = [];
  for (const [stepId, result] of latestStepResults(entries) as Map<string, AnyStepResult>) {
    const summarize = summary && stepId !== 'input' && result?.status === 'success';
    setOwn(steps, stepId, summarize && !summarized.has(stepId) ? summarizeStepResult(result) : result);
    if (summarize) summarizedStepIds.push(stepId);
  }
  const base = await resolveBase(q, entries, undefined, 'snapshot');
  return { state: materializeState(entries, { base }), steps, summarizedStepIds };
}

/**
 * The run's header row and the latest result of some of its steps among the entries up to `upToSeq`.
 * One statement, so both are the same version of the run. Null when the run isn't stored.
 */
export async function readRunSteps(
  q: Queryable,
  { workflowName, runId }: RunKey,
  stepIds: string[],
  { upToSeq, withHeader = false }: { upToSeq?: number; withHeader?: boolean } = {},
): Promise<{ run: RowDataPacket; steps: Record<string, AnyStepResult> } | null> {
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT ${RUN_COLUMNS}, r.resourceId${withHeader ? ', r.header' : ''}, ${ENTRY_COLUMNS}
     FROM ${RUNS} r LEFT JOIN ${ENTRIES} e
       ON e.workflow_name = r.workflow_name AND e.run_id = r.run_id AND e.kind IN ('step', 'step-patch')
         AND ${stepIds.length ? `e.step_id IN (${placeholders(stepIds)})` : 'FALSE'} AND e.seq <= ?
     WHERE r.workflow_name = ? AND r.run_id = ?`,
    [...stepIds, upToSeq ?? MAX_SEQ, workflowName, runId],
  );
  if (!rows[0]) return null;
  const entries = toEntries(rows.filter(row => row.seq !== null));
  return { run: rows[0], steps: Object.fromEntries(latestStepResults(entries)) as Record<string, AnyStepResult> };
}

/** {@link readRunSteps} of one step, with the header, for `loadWorkflowRunStep`. */
export async function readRunStep(q: Queryable, key: RunKey, stepId: string) {
  const read = await readRunSteps(q, key, [stepId], { withHeader: true });
  if (!read) return null;
  const { run, steps } = read;
  return { ...toStoredHeader(run), ...(run.resourceId !== null && { resourceId: run.resourceId }), steps };
}

/**
 * The stored result of a step that a continuation marks. When `copyOf` is set, `result` holds only
 * its status and metadata, which is what the guards look at, and the entry can be written again
 * without reading its payload.
 */
export async function readContinuedStep(
  q: Queryable,
  key: RunKey,
  stepId: string,
): Promise<{ result: AnyStepResult; copyOf?: number } | undefined> {
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT e.seq, e.summary, e.continued, EXISTS (
         SELECT 1 FROM ${ENTRIES} p WHERE p.workflow_name = e.workflow_name AND p.run_id = e.run_id
           AND p.kind = 'step-patch' AND p.step_id = e.step_id AND p.seq > e.seq) AS patched
     FROM ${ENTRIES} e WHERE e.workflow_name = ? AND e.run_id = ? AND e.kind = 'step' AND e.step_id = ?
     ORDER BY e.seq DESC LIMIT 1`,
    [key.workflowName, key.runId, stepId],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.summary === null || Number(row.patched)) {
    return { result: (await readRunSteps(q, key, [stepId]))!.steps[stepId]! };
  }
  const { status, metadata } = JSON.parse(row.summary);
  const result = { status, metadata } as AnyStepResult;
  return { result: Number(row.continued) ? markContinued(result) : result, copyOf: Number(row.seq) };
}

/**
 * Before a run is deleted, stores the full state in place of every `state-base` entry that names it,
 * so the runs built on it keep reading the same state. The caller holds the run's header row.
 */
export async function detachStateChildren(q: Queryable, key: RunKey): Promise<void> {
  const [children] = await q.execute<RowDataPacket[]>(
    `SELECT workflow_name, run_id, seq, payload FROM ${ENTRIES} WHERE base_workflow = ? AND base_run = ? FOR UPDATE`,
    [key.workflowName, key.runId],
  );
  const states = new Map<string, string>();
  for (const child of children) {
    const ref: StateRef = JSON.parse(child.payload);
    const version = `${ref.seq}:${ref.draft === true}`;
    let state = states.get(version);
    if (state === undefined) {
      state = JSON.stringify(await readState(q, key, ref, 'lock'));
      states.set(version, state);
    }
    await q.execute(
      `UPDATE ${ENTRIES} SET kind = 'state', payload = ?, base_workflow = NULL, base_run = NULL WHERE ${OF_RUN} AND seq = ?`,
      [state, child.workflow_name, child.run_id, child.seq],
    );
  }
}

/** Deletes a run and its entries. The caller holds the run's header row. */
export async function deleteRun(q: Queryable, key: RunKey, stateShared: boolean): Promise<void> {
  if (stateShared) await detachStateChildren(q, key);
  for (const table of [ENTRIES, RUNS]) {
    await q.execute(`DELETE FROM ${table} WHERE ${OF_RUN}`, [key.workflowName, key.runId]);
  }
}

/**
 * Marks the state of the run a checkpoint builds on as shared, holding its header row. Throws when the version
 * isn't stored, or is past the run's `lastSeq`: a run only builds on state that already exists, so
 * state bases can't form a loop.
 */
export async function shareStateBase(q: Queryable, key: RunKey, base: StateRef): Promise<void> {
  const run = await lockRun(q, base, false);
  const [rows] = await q.execute<RowDataPacket[]>(
    `SELECT 1 FROM ${ENTRIES} WHERE ${OF_RUN}
       AND ${base.draft ? `kind = 'state-draft' AND seq = ?` : `kind IN ('state', 'state-base') AND seq <= ?`} LIMIT 1`,
    [base.workflowName, base.runId, base.seq],
  );
  if (!run || base.seq > run.lastSeq || !rows[0]) {
    throw new Error(
      `Workflow run ${key.workflowName}/${key.runId} builds on state version ${base.seq} of ${base.workflowName}/${base.runId}, which is not stored`,
    );
  }
  if (!run.stateShared) {
    await q.execute(`UPDATE ${RUNS} SET stateShared = 1 WHERE ${OF_RUN}`, [base.workflowName, base.runId]);
  }
}

/** Deletes the state entries of a run that no version in use reads. The caller holds the run's header row. */
export async function dropUnusedState(
  q: Queryable,
  key: RunKey,
  run: StoredRun,
  protectDraftSeqs: readonly number[] = [],
): Promise<void> {
  const ofRun = [key.workflowName, key.runId];
  const [entries] = await q.execute<RowDataPacket[]>(
    `SELECT seq, kind, draft_on FROM ${ENTRIES} WHERE ${OF_RUN} AND kind NOT IN ('step', 'step-patch')`,
    ofRun,
  );
  const [refs] = await q.execute<RowDataPacket[]>(
    `SELECT payload FROM ${ENTRIES} WHERE base_workflow = ? AND base_run = ?`,
    ofRun,
  );
  const unused = unusedStateEntries(
    entries.map(entry => ({
      seq: Number(entry.seq),
      kind: entry.kind as WorkflowRunEntry['kind'],
      on: entry.draft_on === null ? undefined : (JSON.parse(entry.draft_on) as StateVersion),
    })),
    run.startStateSeq,
    [
      ...refs.map(ref => JSON.parse(ref.payload) as StateRef),
      // A protected draft counts as referenced: its child's linking write may not have landed yet.
      ...protectDraftSeqs.map(seq => ({ seq, draft: true as const })),
    ],
  );
  if (!unused.length) return;
  await q.execute(`DELETE FROM ${ENTRIES} WHERE ${OF_RUN} AND seq IN (${placeholders(unused)})`, [...ofRun, ...unused]);
}

/** Sets `key` as an own property, so a step id such as `__proto__` stays a key of the record. */
export function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}
