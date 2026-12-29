import { randomUUID } from 'node:crypto';
import {
  applyStateColumnsWrite,
  assertWorkflowStepGuard,
  isWorkflowStepConflictError,
  latestStepResults,
  matchesExpectedWorkflowStatus,
  materializeState,
  materializeWorkflowRun,
  mergeStepResult,
  stateBaseOf,
  stateColumnsWrite,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_WORKFLOW_RUNS,
  unusedStateEntries,
  WorkflowStepConflictError,
} from '@mastra/core/storage';
import type {
  StateColumnsWrite,
  StatePatchOp,
  StateRef,
  StateVersion,
  StoredStateColumns,
  StoredWorkflowRunHeader,
  UpdateWorkflowStateOptions,
  WorkflowRunAppendHeader,
  WorkflowRunEntry,
  WorkflowRunHeader,
  WorkflowStepCompletionGuard,
  WorkflowStepStartGuard,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import sql from 'mssql';
import { EXACT_COLLATION, isObjectExistsError } from '../../db';
import type { Queryable } from '../../db/run-fencing';
import { getSchemaName, getTableName } from '../utils';
import { continuedResult, retiredPreviousStep } from './step-guards';

export type RunKey = { workflowName: string; runId: string };
type Steps = Record<string, StepResult<any, any, any, any>>;

/** A row of the runs table, without its header unless it was asked for. */
type RunRow = StoredStateColumns & {
  runToken: string;
  resourceId: string | null;
  status: WorkflowRunStatus;
  lastSeq: number;
  startStateSeq: number;
  stateShared: boolean;
  header?: string;
};
type RunRowWithHeader = RunRow & { header: string };

type EntryRow = {
  runToken: string;
  seq: number;
  first_seq: number | null;
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: string | null;
  baseRunToken: string | null;
};

/** An entry to write. `payload` is undefined when the value is, which reads back apart from a JSON null. */
type EntryInput = {
  kind: WorkflowRunEntry['kind'];
  stepId?: string;
  payload: unknown;
  /** The `runToken` of the run a `state-base` entry builds on. */
  baseRunToken?: string;
  /** For a `step` entry without a payload: it copies the step's stored one with this metadata, as JSON. */
  continuedMetadata?: string;
};

/** A `state-base` payload together with the identity of the run it names. */
type LinkedStateRef = StateRef & { runToken: string };

/** A storage v2 run read as one version. `base` is what `materializeState` takes for `entries`. */
export type StoredRun = {
  row: RunRowWithHeader;
  header: WorkflowRunHeader;
  entries: WorkflowRunEntry[];
  base: Record<string, any> | undefined;
};

/** The result of an append: `row` holds the state columns after it. */
export type Appended = { row: RunRow; headerApplied?: boolean; header?: WorkflowRunHeader };

type StateWrite = { state?: Record<string, any>; stateBase?: StateRef; statePatch?: StatePatchOp[] };

type RunWrite = {
  entries: EntryInput[];
  state: StateColumnsWrite | undefined;
  checkpoint?: boolean;
  startStateSeq?: number;
  header?: WorkflowRunHeader;
  /** Given when the write carries the run's own fields; otherwise they stay as stored. */
  owner?: { resourceId?: string; threadId?: string };
  /** For a write that isn't progress of the run. */
  keepUpdatedAt?: boolean;
};

const RUN_COLUMNS = `[runToken], [resourceId], [status], [lastSeq], [startStateSeq], [stateShared], [stateSeq],
  [statePatchCount], [statePatchBytes], [stateBytes]`;

/** The length of the `step_id` column, which its index has room for. */
const MAX_STEP_ID_LENGTH = 512;
const TOKEN = () => sql.Char(36);
const STEP_KINDS = `('step', 'step-patch')`;
const STATE_START_KINDS = `('state', 'state-base')`;

const parse = (json: string | null) => (json === null ? undefined : JSON.parse(json));

function toEntry(row: EntryRow): WorkflowRunEntry {
  const { seq, kind } = row;
  const payload = parse(row.payload);
  const stepId = row.step_id!;
  switch (kind) {
    case 'step':
      return { seq, kind, stepId, result: payload, ...(row.first_seq !== null && { firstSeq: row.first_seq }) };
    case 'step-patch':
      return { seq, kind, stepId, ops: payload };
    case 'state':
      return { seq, kind, state: payload };
    case 'state-patch':
      return { seq, kind, ops: payload };
    case 'state-base':
      return { seq, kind, base: { ...payload, runToken: row.baseRunToken } };
    case 'state-draft':
      return { seq, kind, ...payload };
  }
}

/**
 * The entries a write adds: one per step, in order, then one per step patch, then the state or state
 * base (a checkpoint with neither starts the state over at `{}`), then the state patch unless a full
 * state was given.
 */
function journalEntries(
  steps: Steps,
  { state, stateBase, statePatch }: StateWrite,
  { checkpoint, stepPatches = {} }: { checkpoint?: boolean; stepPatches?: Record<string, StatePatchOp[]> } = {},
): EntryInput[] {
  const entries: EntryInput[] = [
    ...Object.entries(steps).map(([stepId, payload]) => ({ kind: 'step' as const, stepId, payload })),
    ...Object.entries(stepPatches).map(([stepId, payload]) => ({ kind: 'step-patch' as const, stepId, payload })),
  ];
  if (state !== undefined) return [...entries, { kind: 'state', payload: state }];
  if (stateBase !== undefined) entries.push({ kind: 'state-base', payload: stateBase });
  else if (checkpoint) entries.push({ kind: 'state', payload: {} });
  if (statePatch !== undefined) entries.push({ kind: 'state-patch', payload: statePatch });
  return entries;
}

type StepGuards = {
  startGuard?: WorkflowStepStartGuard;
  completionGuard?: WorkflowStepCompletionGuard;
  continued?: { stepId: string; eventId?: string };
};

type ContinuedStep = {
  /** Whether `stored` is only the `status` and `metadata` of the stored result. */
  partial: boolean;
  stored: { status?: unknown; metadata?: Record<string, any> | null } | null | undefined;
};

function markContinued(stepId: string, { partial, stored }: ContinuedStep): EntryInput {
  const metadata = { ...stored?.metadata, __continuationStarted: true };
  return partial
    ? { kind: 'step', stepId, payload: undefined, continuedMetadata: JSON.stringify(metadata) }
    : { kind: 'step', stepId, payload: { ...stored, metadata } };
}

export function toStoredHeader({ header, ...row }: RunRowWithHeader): StoredWorkflowRunHeader {
  return {
    header: JSON.parse(header),
    lastSeq: row.lastSeq,
    runToken: row.runToken,
    startStateSeq: row.startStateSeq,
    stateSeq: row.stateSeq,
    statePatchCount: row.statePatchCount,
    statePatchBytes: row.statePatchBytes,
    stateBytes: row.stateBytes,
  };
}

/**
 * Storage v2 runs: a header row per run and its append-only entries.
 *
 * Entries are keyed by the run's `runToken`, since workflow name, run id and `seq` together exceed
 * the 900 bytes of a clustered key. The JSON work happens here rather than in SQL.
 *
 * Locks: every method runs inside its caller's transaction. A write locks the run's header row
 * exclusively before it touches an entry, and a read holds a shared lock on it while it reads the
 * entries, so header and entries are always one version. A write that builds on another run locks
 * that run's header before its own. The runs table is clustered by `runToken`, so a read by token
 * takes the row's lock without one on another index, which a delete takes only after the row's.
 */
export class MssqlRunJournal {
  #schema?: string;
  #skipDefaultIndexes?: boolean;

  constructor({ schema, skipDefaultIndexes }: { schema?: string; skipDefaultIndexes?: boolean }) {
    this.#schema = schema;
    this.#skipDefaultIndexes = skipDefaultIndexes;
  }

  get runsTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUNS, schemaName: getSchemaName(this.#schema) });
  }

  get #entriesTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUN_ENTRIES, schemaName: getSchemaName(this.#schema) });
  }

  async createTables(q: Queryable): Promise<void> {
    const id = (length: number) => `NVARCHAR(${length}) COLLATE ${EXACT_COLLATION}`;
    const token = `CHAR(36) COLLATE ${EXACT_COLLATION}`;
    const indexes = (definitions: string) => (this.#skipDefaultIndexes ? '' : `, ${definitions}`);
    const tables = {
      [this.runsTable]: `
        [seq_id] BIGINT IDENTITY(1,1) NOT NULL,
        [workflow_name] ${id(255)} NOT NULL,
        [run_id] ${id(255)} NOT NULL,
        [runToken] ${token} NOT NULL PRIMARY KEY CLUSTERED,
        [resourceId] ${id(400)} NULL,
        [threadId] ${id(400)} NULL,
        [status] VARCHAR(32) COLLATE ${EXACT_COLLATION} NOT NULL,
        [header] NVARCHAR(MAX) NOT NULL,
        [lastSeq] INT NOT NULL,
        [startStateSeq] INT NOT NULL,
        [stateShared] BIT NOT NULL,
        [stateSeq] INT NOT NULL,
        [statePatchCount] INT NOT NULL,
        [statePatchBytes] INT NOT NULL,
        [stateBytes] INT NULL,
        [createdAt] DATETIME2(7) NOT NULL,
        [updatedAt] DATETIME2(7) NOT NULL,
        UNIQUE NONCLUSTERED ([workflow_name], [run_id])${indexes(`
        INDEX [mastra_workflow_runs_name_createdat_idx] ([workflow_name], [createdAt] DESC),
        INDEX [mastra_workflow_runs_name_status_createdat_idx] ([workflow_name], [status], [createdAt] DESC),
        INDEX [mastra_workflow_runs_status_createdat_idx] ([status], [createdAt] DESC),
        INDEX [mastra_workflow_runs_resourceid_createdat_idx] ([resourceId], [createdAt] DESC),
        INDEX [mastra_workflow_runs_threadid_idx] ([threadId])`)}`,
      [this.#entriesTable]: `
        [runToken] ${token} NOT NULL,
        [seq] INT NOT NULL,
        [kind] VARCHAR(12) COLLATE ${EXACT_COLLATION} NOT NULL,
        [step_id] ${id(MAX_STEP_ID_LENGTH)} NULL,
        [payload] NVARCHAR(MAX) NULL,
        [first_seq] INT NULL,
        [baseRunToken] ${token} NULL,
        PRIMARY KEY CLUSTERED ([runToken], [seq])${indexes(`
        INDEX [mastra_workflow_run_entries_step_idx] ([runToken], [kind], [step_id], [seq]),
        INDEX [mastra_workflow_run_entries_state_base_idx] ([baseRunToken])`)}`,
    };
    for (const [table, definition] of Object.entries(tables)) {
      try {
        await q.request().query(`IF OBJECT_ID(N'${table}', N'U') IS NULL CREATE TABLE ${table} (${definition})`);
      } catch (error) {
        // Another server starting at the same time can create the table between the check and the CREATE.
        if (!isObjectExistsError(error)) throw error;
      }
    }
  }

  #byKey(q: Queryable, { workflowName, runId }: RunKey): sql.Request {
    return q.request().input('workflowName', workflowName).input('runId', runId);
  }

  #byToken(q: Queryable, runToken: string): sql.Request {
    return q.request().input('runToken', TOKEN(), runToken);
  }

  /** The run's identity, or undefined when it isn't stored as v2. Takes no lasting lock. */
  async findToken(q: Queryable, run: RunKey): Promise<string | undefined> {
    const { recordset } = await this.#byKey(q, run).query(
      `SELECT [runToken] FROM ${this.runsTable} WHERE [workflow_name] = @workflowName AND [run_id] = @runId`,
    );
    return recordset[0]?.runToken;
  }

  /** The run's header row, or undefined when it isn't stored as v2. Takes no lasting lock. */
  async readHeader(q: Queryable, run: RunKey): Promise<RunRowWithHeader | undefined> {
    const { recordset } = await this.#byKey(q, run).query(
      `SELECT ${RUN_COLUMNS}, [header] FROM ${this.runsTable} WHERE [workflow_name] = @workflowName AND [run_id] = @runId`,
    );
    return recordset[0];
  }

  /**
   * The run's header row, locked against readers and writers until the transaction ends. Two first
   * writes of a run can both find it missing; the loser's insert then fails and its transaction
   * runs again.
   */
  async #lockRun<Header extends boolean>(
    tx: sql.Transaction,
    run: RunKey,
    withHeader: Header,
  ): Promise<(Header extends true ? RunRowWithHeader : RunRow) | undefined> {
    const { recordset } = await this.#byKey(tx, run).query(
      `SELECT ${RUN_COLUMNS}${withHeader ? ', [header]' : ''} FROM ${this.runsTable} WITH (XLOCK, ROWLOCK)
       WHERE [workflow_name] = @workflowName AND [run_id] = @runId`,
    );
    return recordset[0];
  }

  /**
   * Whether a locked run holds a state version. Not past its `lastSeq` as stored before this write:
   * a run can only build on state that already exists, so state bases can't form a loop.
   */
  async #hasStateVersion(tx: sql.Transaction, row: RunRow, { seq, draft }: StateVersion): Promise<boolean> {
    if (seq > row.lastSeq) return false;
    const { recordset } = await this.#byToken(tx, row.runToken)
      .input('seq', sql.Int, seq)
      .query(
        `SELECT TOP (1) 1 AS [found] FROM ${this.#entriesTable} WHERE [runToken] = @runToken
           AND ${draft ? `[kind] = 'state-draft' AND [seq] = @seq` : `[kind] IN ${STATE_START_KINDS} AND [seq] <= @seq`}`,
      );
    return recordset.length > 0;
  }

  /** Marks the state of a locked run as one other runs build on. */
  async #shareState(tx: sql.Transaction, row: RunRow): Promise<void> {
    if (row.stateShared) return;
    await this.#byToken(tx, row.runToken).query(
      `UPDATE ${this.runsTable} SET [stateShared] = 1 WHERE [runToken] = @runToken`,
    );
  }

  /**
   * Writes the header row and the entries of one write to a run `#lockRun` returned, or creates the
   * run. New entries take the `seq`s after the run's `lastSeq`. A checkpoint first deletes the run's
   * entries (only its steps when another run builds on its state); an append deletes the earlier
   * entries of each step it writes, whose position its new entry keeps as `first_seq`.
   */
  async #write(tx: sql.Transaction, run: RunKey, row: RunRow | undefined, write: RunWrite): Promise<RunRow> {
    const previousSeq = row?.lastSeq ?? 0;
    const lastSeq = previousSeq + write.entries.length;
    const next: RunRow = {
      runToken: row?.runToken ?? randomUUID(),
      resourceId: write.owner?.resourceId ?? row?.resourceId ?? null,
      status: write.header?.status ?? row!.status,
      stateShared: row?.stateShared ?? false,
      lastSeq,
      startStateSeq: write.checkpoint ? lastSeq : (write.startStateSeq ?? row?.startStateSeq ?? 0),
      ...applyStateColumnsWrite(row, write.state, lastSeq),
    };

    const values: Record<string, [sql.ISqlType | (() => sql.ISqlType), unknown]> = {
      resourceId: [sql.NVarChar, next.resourceId],
      status: [sql.VarChar(32), next.status],
      lastSeq: [sql.Int, next.lastSeq],
      startStateSeq: [sql.Int, next.startStateSeq],
      stateSeq: [sql.Int, next.stateSeq],
      statePatchCount: [sql.Int, next.statePatchCount],
      statePatchBytes: [sql.Int, next.statePatchBytes],
      stateBytes: [sql.Int, next.stateBytes],
      ...(!write.keepUpdatedAt && { updatedAt: [sql.DateTime2, new Date()] }),
      ...(write.header && { header: [sql.NVarChar(sql.MAX), JSON.stringify(write.header)] }),
      ...(write.owner && { threadId: [sql.NVarChar, write.owner.threadId ?? null] }),
    };
    const request = this.#byKey(tx, run)
      .input('token', TOKEN(), next.runToken)
      .input('previousSeq', sql.Int, previousSeq);
    for (const [name, [type, value]] of Object.entries(values)) request.input(name, type, value);
    const columns = Object.keys(values);
    const statements = [
      row
        ? `UPDATE ${this.runsTable} SET ${columns.map(name => `[${name}] = @${name}`).join(', ')} WHERE [runToken] = @token;`
        : `INSERT INTO ${this.runsTable}
             ([workflow_name], [run_id], [runToken], [stateShared], [createdAt], ${columns.map(name => `[${name}]`).join(', ')})
           VALUES (@workflowName, @runId, @token, 0, @updatedAt, ${columns.map(name => `@${name}`).join(', ')});`,
    ];
    if (write.checkpoint && row) {
      statements.push(
        `DELETE FROM ${this.#entriesTable} WHERE [runToken] = @token${row.stateShared ? ` AND [kind] IN ${STEP_KINDS}` : ''};`,
      );
    }
    if (write.entries.length > 0) {
      const tooLong = write.entries.find(({ stepId }) => stepId !== undefined && stepId.length > MAX_STEP_ID_LENGTH);
      if (tooLong) {
        // OPENJSON would cut the id without an error.
        throw new Error(
          `Step id "${tooLong.stepId!.slice(0, 50)}..." has ${tooLong.stepId!.length} characters. Storage v2 on SQL Server takes at most ${MAX_STEP_ID_LENGTH}.`,
        );
      }
      // Each payload is a JSON string inside the array, which keeps a JSON null apart from a missing one.
      const entries = write.entries.map(({ payload, ...entry }, index) => ({
        ...entry,
        seq: previousSeq + index + 1,
        payload: JSON.stringify(payload),
      }));
      request.input('entries', sql.NVarChar(sql.MAX), JSON.stringify(entries));
      statements.push(
        `INSERT INTO ${this.#entriesTable} ([runToken], [seq], [kind], [step_id], [payload], [baseRunToken], [first_seq])
         SELECT @token, e.[seq], e.[kind], e.[stepId],
           CASE WHEN e.[continuedMetadata] IS NULL THEN e.[payload] ELSE (
             SELECT TOP (1) JSON_MODIFY(o.[payload], '$.metadata', JSON_QUERY(e.[continuedMetadata])) FROM ${this.#entriesTable} o
             WHERE o.[runToken] = @token AND o.[kind] = 'step' AND o.[step_id] = e.[stepId] COLLATE ${EXACT_COLLATION}
             ORDER BY o.[seq] DESC
           ) END, e.[baseRunToken],
           CASE WHEN e.[kind] = 'step' THEN (
             SELECT MIN(COALESCE(o.[first_seq], o.[seq])) FROM ${this.#entriesTable} o
             WHERE o.[runToken] = @token AND o.[kind] = 'step' AND o.[step_id] = e.[stepId] COLLATE ${EXACT_COLLATION}
           ) END
         FROM OPENJSON(@entries) WITH (
           [seq] INT, [kind] VARCHAR(12), [stepId] NVARCHAR(512), [payload] NVARCHAR(MAX), [baseRunToken] CHAR(36),
           [continuedMetadata] NVARCHAR(MAX)
         ) e;`,
      );
    }
    if (!write.checkpoint && write.entries.some(entry => entry.kind === 'step')) {
      statements.push(
        `DELETE FROM ${this.#entriesTable} WHERE [runToken] = @token AND [kind] IN ${STEP_KINDS} AND [seq] <= @previousSeq
           AND [step_id] IN (
             SELECT [stepId] COLLATE ${EXACT_COLLATION} FROM OPENJSON(@entries) WITH ([kind] VARCHAR(12), [stepId] NVARCHAR(512))
             WHERE [kind] = 'step');`,
      );
    }
    await request.query(statements.join('\n'));
    return next;
  }

  async checkpoint(
    tx: sql.Transaction,
    run: RunKey,
    {
      header,
      steps,
      state,
      stateBase,
      statePatch,
      resourceId,
      threadId,
      expectedStatus,
      expectedLastTriggerEventId,
      requireStoredRun,
      expectedRunToken,
    }: StateWrite & {
      header: WorkflowRunHeader;
      steps: Steps;
      resourceId?: string;
      threadId?: string;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
      expectedLastTriggerEventId?: string | null;
      requireStoredRun?: boolean;
      expectedRunToken?: string;
    },
  ): Promise<RunRow | null> {
    const base = state === undefined ? stateBase : undefined;
    const baseRow = base && (await this.#lockRun(tx, base, false));
    const row = await this.#lockRun(tx, run, expectedLastTriggerEventId !== undefined);
    // A run read and then deleted isn't created again.
    if (!row && requireStoredRun) return null;
    if (row) {
      if (expectedRunToken !== undefined && row.runToken !== expectedRunToken) return null;
      if (!matchesExpectedWorkflowStatus(row.status, expectedStatus)) return null;
      if (expectedLastTriggerEventId !== undefined) {
        const { appliedTriggerEventIds }: WorkflowRunHeader = JSON.parse(row.header!);
        if ((appliedTriggerEventIds?.at(-1) ?? null) !== expectedLastTriggerEventId) return null;
      }
    }
    if (base) {
      if (!baseRow || !(await this.#hasStateVersion(tx, baseRow, base))) {
        throw new Error(
          `Workflow run ${run.workflowName}/${run.runId} builds on state version ${base.seq} of ${base.workflowName}/${base.runId}, which is not stored`,
        );
      }
      await this.#shareState(tx, baseRow);
      // A run can build on an earlier version of its own state, which this write must then keep.
      if (row?.runToken === baseRow.runToken) row.stateShared = true;
    }

    const entries = journalEntries(steps, { state, stateBase: base, statePatch }, { checkpoint: true });
    return this.#write(tx, run, row, {
      entries: entries.map(entry =>
        entry.kind === 'state-base' ? { ...entry, baseRunToken: baseRow!.runToken } : entry,
      ),
      state: stateColumnsWrite({ state, stateBase, statePatch }, true),
      checkpoint: true,
      header,
      owner: { resourceId, threadId },
    });
  }

  /** An append with a header, which creates the run when it isn't stored. */
  async appendWithHeader(
    tx: sql.Transaction,
    run: RunKey,
    args: {
      header: WorkflowRunHeader;
      steps: Steps;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startStateSeq?: number;
      resourceId?: string;
      threadId?: string;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    },
  ): Promise<RunRow | null> {
    const row = await this.#lockRun(tx, run, false);
    if (row && !matchesExpectedWorkflowStatus(row.status, args.expectedStatus)) return null;
    return this.#write(tx, run, row, {
      entries: journalEntries(args.steps, args, { stepPatches: args.stepPatches }),
      state: stateColumnsWrite(args, false),
      startStateSeq: args.startStateSeq,
      header: args.header,
      owner: { resourceId: args.resourceId, threadId: args.threadId },
    });
  }

  /**
   * A header-less append, checked by its step guards against the run as stored. Null when the run
   * isn't stored or its status isn't expected.
   */
  async append(
    tx: sql.Transaction,
    run: RunKey,
    args: {
      steps: Steps;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startStateSeq?: number;
      expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
    } & StepGuards &
      Pick<WorkflowRunAppendHeader, 'requestContext' | 'headerPatch'>,
  ): Promise<Appended | null> {
    const { startGuard, completionGuard, headerPatch } = args;
    const guarded = !!(startGuard || completionGuard);
    const row = await this.#lockRun(tx, run, guarded || args.requestContext !== undefined || !!headerPatch);
    if (row && !matchesExpectedWorkflowStatus(row.status, args.expectedStatus)) return null;

    const pruneOnly = completionGuard?.pruneOnly;
    const guardedSteps = guarded ? await this.#guardSteps(tx, row, args) : [];
    if (!row) return null;
    // A prune only marks the step; it leaves state and request context as stored.
    const state = pruneOnly ? {} : { state: args.state, statePatch: args.statePatch };
    const requestContext = pruneOnly ? undefined : args.requestContext;

    const stored: WorkflowRunHeader | undefined = parse(row.header ?? null);
    let header = stored;
    if (header && requestContext !== undefined) {
      header = { ...header, requestContext: { ...header.requestContext, ...requestContext } };
    }
    let headerApplied = false;
    if (header && headerPatch) {
      const { expectedStatus, ...patch } = headerPatch;
      headerApplied = matchesExpectedWorkflowStatus(row.status, expectedStatus);
      if (headerApplied) header = { ...header, ...patch };
    }
    const next = await this.#write(tx, run, row, {
      entries: [
        ...guardedSteps,
        ...journalEntries(guarded ? {} : args.steps, state, { stepPatches: args.stepPatches }),
      ],
      state: stateColumnsWrite(state, false),
      startStateSeq: args.startStateSeq,
      header: header === stored ? undefined : header,
    });
    // Copied through JSON, so the header returned is the one stored, without what JSON drops.
    return { row: next, ...(headerPatch && { headerApplied, header: JSON.parse(JSON.stringify(header)) }) };
  }

  /**
   * The step entries a guarded append writes. Throws `WorkflowStepConflictError` when the guard
   * refuses it. `continued` names a step to mark as continued without its result: the predecessor
   * under `startGuard`, otherwise the guarded step itself.
   */
  async #guardSteps(
    tx: sql.Transaction,
    row: RunRow | undefined,
    { steps, startGuard, completionGuard, continued }: StepGuards & { steps: Steps },
  ): Promise<EntryInput[]> {
    const prunedByName = completionGuard?.pruneOnly ? continued?.stepId : undefined;
    const [stepId, ...others] = prunedByName === undefined ? Object.keys(steps) : [prunedByName];
    if (stepId === undefined || others.length > 0) throw new Error('A guarded append writes exactly one step');

    let snapshot: WorkflowRunState | null = null;
    let continuedStep: ContinuedStep | undefined;
    if (row) {
      // The guards read only the guarded step and its predecessor.
      const previousStepId = startGuard?.previousStep?.stepId;
      const stepIds = prunedByName === undefined ? [stepId, ...(previousStepId ? [previousStepId] : [])] : [];
      const entries = await this.#readSteps(tx, row.runToken, stepIds);
      snapshot = materializeWorkflowRun(JSON.parse(row.header!), entries);
      if (continued) continuedStep = await this.#readContinuedStep(tx, row.runToken, continued.stepId);
      if (prunedByName !== undefined && continuedStep) {
        snapshot.context = { [stepId]: continuedStep.stored } as WorkflowRunState['context'];
      }
    }
    try {
      assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!row || !isWorkflowStepConflictError(error)) throw error;
      if (error.reason === 'stale' && prunedByName !== undefined && continuedStep) {
        // The conflict reports the stored result, which `#readContinuedStep` may have left out.
        const full = latestStepResults(await this.#readSteps(tx, row.runToken, [stepId])).get(stepId);
        throw new WorkflowStepConflictError('stale', full as StepResult<any, any, any, any>);
      }
      if (error.reason !== 'completed') throw error;
      // This conflict carries the whole run as stored, which core needs to recover the delivery.
      const [stored] = await this.readRuns(tx, [row.runToken]);
      const full = toSnapshot(stored!);
      throw new WorkflowStepConflictError('completed', error.storedResult, full.requestContext, full);
    }

    if (prunedByName !== undefined) return [markContinued(stepId, continuedStep!)];
    const { context } = snapshot!;
    const result = steps[stepId]!;
    const retired = retiredPreviousStep(context, stepId, startGuard);
    const entries = journalEntries(
      {
        [stepId]: completionGuard?.pruneOnly ? continuedResult(context[stepId], result) : result,
        ...(retired && { [retired[0]]: retired[1] }),
      },
      {},
    );
    if (continuedStep && continued!.stepId !== stepId) {
      const { status, metadata } = continuedStep.stored ?? {};
      if (status === 'success' && metadata?.startedBy === continued!.eventId) {
        entries.push(markContinued(continued!.stepId, continuedStep));
      }
    }
    return entries;
  }

  /**
   * What decides whether a step can be marked as continued: its stored `status` and `metadata`, so
   * its result stays in the database. The full result when step patches follow its entry, since they
   * can change either, or when the entry holds no object. Undefined when the step has no entry.
   */
  async #readContinuedStep(tx: sql.Transaction, runToken: string, stepId: string): Promise<ContinuedStep | undefined> {
    const { recordset } = await this.#byToken(tx, runToken)
      .input('stepId', stepId)
      .query(
        `SELECT TOP (1) o.[partial], CASE WHEN o.[partial] = 1 THEN JSON_VALUE(o.[payload], '$.status') END AS [status],
           CASE WHEN o.[partial] = 1 THEN JSON_QUERY(o.[payload], '$.metadata') END AS [metadata]
         FROM (
           SELECT e.[seq], e.[payload], CASE WHEN LEFT(e.[payload], 1) = '{' AND NOT EXISTS (
             SELECT 1 FROM ${this.#entriesTable} p WHERE p.[runToken] = @runToken AND p.[kind] = 'step-patch'
               AND p.[step_id] = e.[step_id] AND p.[seq] > e.[seq]) THEN 1 ELSE 0 END AS [partial]
           FROM ${this.#entriesTable} e WHERE e.[runToken] = @runToken AND e.[kind] = 'step' AND e.[step_id] = @stepId
         ) o ORDER BY o.[seq] DESC`,
      );
    const row = recordset[0];
    if (!row) return undefined;
    if (row.partial) return { partial: true, stored: { status: row.status, metadata: parse(row.metadata) } };
    const stored = latestStepResults(await this.#readSteps(tx, runToken, [stepId])).get(stepId);
    return { partial: false, stored: stored as ContinuedStep['stored'] };
  }

  async mergeStep(
    tx: sql.Transaction,
    run: RunKey,
    {
      stepId,
      result,
      requestContext,
      statePatch,
    }: {
      stepId: string;
      result: StepResult<any, any, any, any>;
      requestContext?: Record<string, any>;
      statePatch?: StatePatchOp[];
    },
  ): Promise<{ row: RunRow; result: StepResult<any, any, any, any> } | null> {
    const row = await this.#lockRun(tx, run, false);
    if (!row) return null;
    const stored = latestStepResults(await this.#readSteps(tx, row.runToken, [stepId])).get(stepId);
    const merged = mergeStepResult(stored as StepResult<any, any, any, any> | undefined, result);
    const appended = await this.append(tx, run, { steps: { [stepId]: merged }, requestContext, statePatch });
    return appended && { row: appended.row, result: merged };
  }

  /** Patches the header. Undefined when the run isn't stored or its status isn't expected. */
  async patchHeader(
    tx: sql.Transaction,
    run: RunKey,
    { expectedStatus, ...patch }: UpdateWorkflowStateOptions,
  ): Promise<StoredWorkflowRunHeader | undefined> {
    const row = await this.#lockRun(tx, run, true);
    if (!row || !matchesExpectedWorkflowStatus(row.status, expectedStatus)) return undefined;
    const header = { ...(JSON.parse(row.header) as WorkflowRunHeader), ...patch };
    await this.#write(tx, run, row, { entries: [], state: undefined, header });
    return { ...toStoredHeader(row), header };
  }

  /** Appends `state` as a full state entry while the run's `stateSeq` is still `stateSeq`. */
  async writeFullState(
    tx: sql.Transaction,
    run: RunKey,
    { stateSeq, state }: { stateSeq: number; state: Record<string, any> },
  ): Promise<void> {
    const row = await this.#lockRun(tx, run, false);
    if (!row || row.stateSeq !== stateSeq) return;
    await this.#write(tx, run, row, {
      entries: [{ kind: 'state', payload: state }],
      state: stateColumnsWrite({ state }, false),
      keepUpdatedAt: true,
    });
  }

  /** Appends a draft of the run's state and returns its `seq`, or undefined when the run isn't stored. */
  async appendDraft(tx: sql.Transaction, run: RunKey, payload: unknown): Promise<number | undefined> {
    const row = await this.#lockRun(tx, run, false);
    if (!row) return undefined;
    const { lastSeq } = await this.#write(tx, run, row, {
      entries: [{ kind: 'state-draft', payload }],
      state: undefined,
      keepUpdatedAt: true,
    });
    await this.#shareState(tx, row);
    return lastSeq;
  }

  async dropUnusedStateEntries(
    tx: sql.Transaction,
    run: RunKey,
    {
      expectedLastSeq,
      expectedRunToken,
      protectDraftSeqs = [],
    }: { expectedLastSeq: number; expectedRunToken?: string; protectDraftSeqs?: readonly number[] },
  ): Promise<void> {
    // The lock also holds off a nested run that starts to build on this state.
    const row = await this.#lockRun(tx, run, false);
    if (!row || row.lastSeq !== expectedLastSeq) return;
    if (expectedRunToken !== undefined && row.runToken !== expectedRunToken) return;
    const { recordset } = await this.#byToken(tx, row.runToken).query(
      `SELECT [seq], [kind], CASE WHEN [kind] = 'state-draft' THEN JSON_QUERY([payload], '$.on') END AS [on]
       FROM ${this.#entriesTable} WHERE [runToken] = @runToken AND [kind] NOT IN ${STEP_KINDS} ORDER BY [seq]`,
    );
    const children = await this.#readChildren(tx, row.runToken);
    const unused = unusedStateEntries(
      recordset.map(({ seq, kind, on }) => ({ seq, kind, on: parse(on) as StateVersion | undefined })),
      row.startStateSeq,
      [
        ...children.map(child => child.ref),
        // A protected draft counts as referenced: its child's linking write may not have landed yet.
        ...protectDraftSeqs.map(seq => ({ seq, draft: true as const })),
      ],
    );
    if (unused.length === 0) return;
    await this.#byToken(tx, row.runToken)
      .input('seqs', JSON.stringify(unused))
      .query(
        `DELETE FROM ${this.#entriesTable} WHERE [runToken] = @runToken
           AND [seq] IN (SELECT CAST([value] AS INT) FROM OPENJSON(@seqs))`,
      );
  }

  /** Deletes the run unless `matches` refuses its header. Returns whether it is gone. */
  async delete(tx: sql.Transaction, run: RunKey, matches?: (header: WorkflowRunHeader) => boolean): Promise<boolean> {
    const row = await this.#lockRun(tx, run, !!matches);
    if (!row) return true;
    if (matches && !matches(JSON.parse(row.header!))) return false;
    if (row.stateShared) await this.#detachChildren(tx, row.runToken);
    await this.#byToken(tx, row.runToken).query(
      `DELETE FROM ${this.#entriesTable} WHERE [runToken] = @runToken;
       DELETE FROM ${this.runsTable} WHERE [runToken] = @runToken;`,
    );
    return true;
  }

  /** The `state-base` entries that build on a run. */
  async #readChildren(tx: sql.Transaction, runToken: string) {
    const { recordset } = await this.#byToken(tx, runToken).query(
      `SELECT [runToken], [seq], [payload] FROM ${this.#entriesTable} WHERE [baseRunToken] = @runToken`,
    );
    return recordset.map(row => ({
      runToken: row.runToken as string,
      seq: row.seq as number,
      ref: JSON.parse(row.payload) as StateRef,
    }));
  }

  /**
   * Before a run is deleted, stores the full state in place of every `state-base` entry built on
   * it, so the runs built on it keep reading the same state.
   */
  async #detachChildren(tx: sql.Transaction, runToken: string): Promise<void> {
    const states = new Map<string, string>();
    for (const child of await this.#readChildren(tx, runToken)) {
      const version = `${child.ref.seq}:${child.ref.draft === true}`;
      let state = states.get(version);
      if (state === undefined) {
        state = JSON.stringify((await this.#stateAt(tx, runToken, child.ref)) ?? {});
        states.set(version, state);
      }
      await this.#byToken(tx, child.runToken)
        .input('seq', sql.Int, child.seq)
        .input('base', TOKEN(), runToken)
        .input('state', sql.NVarChar(sql.MAX), state)
        .query(
          `UPDATE ${this.#entriesTable} SET [kind] = 'state', [payload] = @state, [baseRunToken] = NULL
           WHERE [runToken] = @runToken AND [seq] = @seq AND [baseRunToken] = @base`,
        );
    }
  }

  async #readEntries(q: Queryable, runTokens: string[]): Promise<Map<string, WorkflowRunEntry[]>> {
    const { recordset } = await q
      .request()
      .input('runTokens', JSON.stringify(runTokens))
      .query<EntryRow>(
        `SELECT e.* FROM ${this.#entriesTable} e
         WHERE e.[runToken] IN (SELECT CAST([value] AS CHAR(36)) COLLATE ${EXACT_COLLATION} FROM OPENJSON(@runTokens))
           AND e.[kind] <> 'state-draft'
           AND (e.[kind] IN ${STEP_KINDS} OR e.[seq] >= COALESCE((
             SELECT MAX(b.[seq]) FROM ${this.#entriesTable} b
             WHERE b.[runToken] = e.[runToken] AND b.[kind] IN ${STATE_START_KINDS}), 0))
         ORDER BY e.[seq]`,
      );
    const entries = new Map<string, WorkflowRunEntry[]>(runTokens.map(token => [token, []]));
    for (const row of recordset) entries.get(row.runToken)!.push(toEntry(row));
    return entries;
  }

  /** The entries of some steps up to `upToSeq` (all without it). */
  async #readSteps(q: Queryable, runToken: string, stepIds: string[], upToSeq?: number): Promise<WorkflowRunEntry[]> {
    const { recordset } = await this.#byToken(q, runToken)
      .input('stepIds', JSON.stringify(stepIds))
      .input('upToSeq', sql.Int, upToSeq ?? null)
      .query<EntryRow>(
        `SELECT * FROM ${this.#entriesTable}
         WHERE [runToken] = @runToken AND [kind] IN ${STEP_KINDS} AND (@upToSeq IS NULL OR [seq] <= @upToSeq)
           AND [step_id] IN (SELECT [value] COLLATE ${EXACT_COLLATION} FROM OPENJSON(@stepIds))
         ORDER BY [seq]`,
      );
    return recordset.map(toEntry);
  }

  /** The entries `materializeState` takes for a version of the run's state. */
  async #readState(q: Queryable, runToken: string, at: StateVersion | undefined): Promise<WorkflowRunEntry[]> {
    // The drafts a draft is on can build on any earlier version, so it takes every state entry.
    const from = at?.draft
      ? ''
      : `AND [kind] <> 'state-draft' AND [seq] >= COALESCE((
           SELECT MAX(b.[seq]) FROM ${this.#entriesTable} b
           WHERE b.[runToken] = @runToken AND b.[kind] IN ${STATE_START_KINDS} AND (@seq IS NULL OR b.[seq] <= @seq)), 0)`;
    const { recordset } = await this.#byToken(q, runToken)
      .input('seq', sql.Int, at?.seq ?? null)
      .query<EntryRow>(
        `SELECT * FROM ${this.#entriesTable}
         WHERE [runToken] = @runToken AND [kind] NOT IN ${STEP_KINDS} AND (@seq IS NULL OR [seq] <= @seq) ${from}
         ORDER BY [seq]`,
      );
    return recordset.map(toEntry);
  }

  /**
   * Resolves the state another run's version gives `entries`, and returns it with the entries it
   * belongs to. The caller holds a lock on the run's header, but deleting the run it builds on
   * replaces the link without that lock. So when that run is gone, `readAgain` finds what replaced it.
   */
  async #withBase(
    tx: sql.Transaction,
    entries: WorkflowRunEntry[],
    at: StateVersion | undefined,
    readAgain: () => Promise<WorkflowRunEntry[]>,
  ): Promise<{ entries: WorkflowRunEntry[]; base: Record<string, any> | undefined }> {
    const ref = stateBaseOf(entries, at) as LinkedStateRef | undefined;
    if (!ref) return { entries, base: undefined };
    const base = await this.#stateAt(tx, ref.runToken, ref);
    if (base) return { entries, base };
    const current = await readAgain();
    const currentRef = stateBaseOf(current, at) as LinkedStateRef | undefined;
    // A delete replaces the links in the transaction that removes the run, so a link that is still
    // there means damaged data, which reads as an empty state.
    if (currentRef?.runToken === ref.runToken) return { entries: current, base: {} };
    return this.#withBase(tx, current, at, readAgain);
  }

  /** The run's state as of `at` (latest without it), or null when the run isn't stored. */
  async #stateAt(tx: sql.Transaction, runToken: string, at?: StateVersion): Promise<Record<string, any> | null> {
    // Held until the transaction ends, so the run can't be deleted or written while it is read.
    const { recordset } = await this.#byToken(tx, runToken).query(
      `SELECT 1 AS [found] FROM ${this.runsTable} WITH (REPEATABLEREAD, ROWLOCK) WHERE [runToken] = @runToken`,
    );
    if (!recordset[0]) return null;
    const read = () => this.#readState(tx, runToken, at);
    const { entries, base } = await this.#withBase(tx, await read(), at, read);
    return materializeState(entries, { at, base });
  }

  async loadState(tx: sql.Transaction, run: RunKey, seq?: number): Promise<Record<string, any> | null> {
    const runToken = await this.findToken(tx, run);
    return runToken === undefined ? null : this.#stateAt(tx, runToken, seq === undefined ? undefined : { seq });
  }

  /** The stored runs among `runTokens`, in no particular order. */
  async readRuns(tx: sql.Transaction, runTokens: string[]): Promise<StoredRun[]> {
    const { recordset } = await tx
      .request()
      .input('runTokens', JSON.stringify(runTokens))
      .query<RunRowWithHeader>(
        `SELECT ${RUN_COLUMNS}, [header] FROM ${this.runsTable} WITH (REPEATABLEREAD, ROWLOCK)
         WHERE [runToken] IN (SELECT CAST([value] AS CHAR(36)) COLLATE ${EXACT_COLLATION} FROM OPENJSON(@runTokens))`,
      );
    if (recordset.length === 0) return [];
    const entriesByToken = await this.#readEntries(
      tx,
      recordset.map(row => row.runToken),
    );
    const runs: StoredRun[] = [];
    for (const row of recordset) {
      const { runToken } = row;
      const readAgain = async () => (await this.#readEntries(tx, [runToken])).get(runToken)!;
      const resolved = await this.#withBase(tx, entriesByToken.get(runToken)!, undefined, readAgain);
      runs.push({ row, header: JSON.parse(row.header), ...resolved });
    }
    return runs;
  }

  /** The run's header row and the latest results of some steps, read as one version. */
  async loadSteps(
    tx: sql.Transaction,
    run: RunKey,
    stepIds: string[],
    upToSeq?: number,
  ): Promise<{ row: RunRowWithHeader; steps: Steps } | null> {
    const { recordset } = await this.#byKey(tx, run).query<RunRowWithHeader>(
      `SELECT ${RUN_COLUMNS}, [header] FROM ${this.runsTable} WITH (REPEATABLEREAD, ROWLOCK)
       WHERE [workflow_name] = @workflowName AND [run_id] = @runId`,
    );
    const row = recordset[0];
    if (!row) return null;
    const entries = await this.#readSteps(tx, row.runToken, stepIds, upToSeq);
    return { row, steps: Object.fromEntries(latestStepResults(entries)) as Steps };
  }
}

export function toSnapshot({ header, entries, base }: StoredRun): WorkflowRunState {
  return materializeWorkflowRun(header, entries, base);
}
