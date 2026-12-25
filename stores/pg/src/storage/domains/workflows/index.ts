import { restoreToolArgsOrder, saveToolArgsOrder } from '@internal/core/tool-args-order';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import {
  materializeState,
  materializeWorkflowRun,
  mergeStepResult,
  mergeWorkflowStepResult,
  assertWorkflowStepGuard,
  isWorkflowStepConflictError,
  latestStepResults,
  WorkflowStepConflictError,
  normalizePerPage,
  pickStateKeys,
  stateBaseOf,
  stateColumnsWrite,
  STEP_RESULT_SUMMARY_FIELDS,
  summarizeStepResult,
  unusedStateEntries,
  TABLE_WORKFLOW_SNAPSHOT,
  TABLE_WORKFLOW_RUN_OWNERS,
  TABLE_WORKFLOW_RUNS,
  TABLE_WORKFLOW_RUN_ENTRIES,
  TABLE_SCHEMAS,
  RUN_FENCING_TABLE_SCHEMAS,
  WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS,
  matchesExpectedWorkflowStatus,
  WorkflowsStorage,
  createStorageErrorId,
  isRunFenceConflictError,
  resolveRunFence,
} from '@mastra/core/storage';
import type {
  ClaimRunOwnershipInput,
  ClaimRunOwnershipResult,
  RenewRunOwnershipInput,
  RenewRunOwnershipResult,
  RunFence,
  RunOwnershipRecord,
  WorkflowStepStartGuard,
  WorkflowStepCompletionGuard,
  UpdateWorkflowStateOptions,
  StateColumnsWrite,
  StatePatchOp,
  StateRef,
  StateVersion,
  StorageListWorkflowRunsInput,
  StoredStateColumns,
  StoredWorkflowRun,
  StoredWorkflowRunHeader,
  WorkflowRun,
  WorkflowRunAppendHeader,
  WorkflowRunContinuingAppend,
  WorkflowRunEntry,
  WorkflowRunHeader,
  WorkflowRuns,
  CreateIndexOptions,
  TABLE_NAMES,
  PruneOptions,
  PruneResult,
  RetentionTablesDescriptor,
  StorageColumn,
  TableRetentionPolicy,
} from '@mastra/core/storage';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '@mastra/core/workflows';
import { schemaNamePrefix } from '../../../shared/schema-name';
import { runFlight, sendsFlightsTogether } from '../../client';
import type { TxOptions } from '../../client';
import {
  PgDB,
  resolvePgConfig,
  generateTableSQL,
  generateIndexSQL,
  getSchemaName as dbGetSchemaName,
  getTableName as dbGetTableName,
} from '../../db';
import type { PgDomainConfig } from '../../db';
import { buildConstraintName, normalizeDefaultIndexNames } from '../../db/constraint-utils';
import {
  assertRunFence,
  DB_NOW_MS,
  fencedResultSql,
  runFenceCte,
  runFencedFlight,
  runFencedStatement,
  runFenceParams,
  serializeFenced,
} from '../../db/run-fencing';
import type { Queryable } from '../../db/run-fencing';
import { toPgJson } from '../../db/sanitize-json';
import { runPrune, resolveTargets } from '../../retention';

/** A saved run as JSON. `jsonb` reorders keys, so tool call arguments are saved with their key order. */
const toRunJson = (value: unknown) => toPgJson(value, saveToolArgsOrder);

function getSchemaName(schema?: string) {
  return schema ? `"${schema}"` : '"public"';
}

function getTableName({ indexName, schemaName }: { indexName: string; schemaName?: string }) {
  const quotedIndexName = `"${indexName}"`;
  return schemaName ? `${schemaName}.${quotedIndexName}` : quotedIndexName;
}

interface RunOwnerRow {
  /** BIGINT columns come back as strings. */
  generation: string | number;
  ownerId: string;
  leaseExpiresAt: string | number | null;
  updatedAt: string | number;
  nowMs: string | number;
}

const RUN_OWNER_COLUMNS = `generation, "ownerId", "leaseExpiresAt", "updatedAt", ${DB_NOW_MS} AS "nowMs"`;

function toRunOwnershipRecord(runId: string, row: RunOwnerRow): RunOwnershipRecord {
  const leaseExpiresAt = row.leaseExpiresAt === null ? null : Number(row.leaseExpiresAt);
  return {
    runId,
    generation: Number(row.generation),
    ownerId: row.ownerId,
    leaseExpiresAt: leaseExpiresAt === null ? null : new Date(leaseExpiresAt),
    live: leaseExpiresAt !== null && leaseExpiresAt > Number(row.nowMs),
    updatedAt: new Date(Number(row.updatedAt)),
  };
}

/** Base name (before any schema prefix) of the expression index backing the status filter. */
const WORKFLOW_SNAPSHOT_STATUS_INDEX = 'mastra_workflow_snapshot_name_status_createdat_idx';

/**
 * Schema-prefixed name of the status index, lowercased and truncated the same way Postgres
 * stores it, so the init snapshot's index set answers "does it exist?" without a probe or a
 * no-op `CREATE INDEX` (schema-prefixed names routinely exceed the 63-byte limit).
 * Exported for tests.
 */
export function workflowSnapshotStatusIndexName(schemaName?: string): string {
  return buildConstraintName({
    baseName: WORKFLOW_SNAPSHOT_STATUS_INDEX,
    schemaName: schemaName && schemaName !== 'public' ? schemaName : undefined,
  });
}

/**
 * Keys of the status expression index. The statement below and the check against a configured index
 * claiming the same name both read this list, so the two can never describe different indexes.
 */
const WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS = ['workflow_name', `(snapshot ->> 'status')`, '"createdAt" DESC'];

/**
 * Expression index on `(workflow_name, snapshot->>'status', "createdAt" DESC)` so
 * listWorkflowRuns() status filters can use an index instead of scanning every snapshot.
 *
 * `concurrently` is set by init, which may build the index on a large existing table while
 * other processes keep writing to it. The exported DDL stays plain because migration
 * tooling often wraps statements in a transaction, where CONCURRENTLY is rejected.
 */
function workflowSnapshotStatusIndexSQL(indexName: string, schemaName?: string, concurrently = false): string {
  const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(schemaName) });
  return `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${indexName}" ON ${tableName} (${WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS.join(', ')})`;
}

/** Base name (before any schema prefix) of the status-only expression index. */
const WORKFLOW_SNAPSHOT_STATUS_ONLY_INDEX = 'mastra_workflow_snapshot_status_createdat_idx';

/**
 * Schema-prefixed name of the status-only index (see workflowSnapshotStatusIndexName).
 *
 * Hashes on truncation like the threadId index: this name is new, and with a schema name of
 * 14+ bytes plain truncation collapses it into the other `<schema>_mastra_workflow_snapshot_`
 * identifiers, so `CREATE INDEX IF NOT EXISTS` would silently skip it. The status index keeps
 * plain truncation because its truncated name already exists in deployed catalogs.
 * Exported for tests.
 */
export function workflowSnapshotStatusOnlyIndexName(schemaName?: string): string {
  return buildConstraintName({
    baseName: WORKFLOW_SNAPSHOT_STATUS_ONLY_INDEX,
    schemaName: schemaName && schemaName !== 'public' ? schemaName : undefined,
    hashWhenTruncated: true,
  });
}

/** Keys of the status-only expression index; see {@link WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS}. */
const WORKFLOW_SNAPSHOT_STATUS_ONLY_INDEX_COLUMNS = [`(snapshot ->> 'status')`, '"createdAt" DESC'];

/**
 * Expression index on `(snapshot ->> 'status', "createdAt" DESC)` so a status filter with no
 * workflow name can use an index. The status index above leads with `workflow_name`, so it
 * cannot narrow a status-only scan. See {@link workflowSnapshotStatusIndexSQL} for `concurrently`.
 */
function workflowSnapshotStatusOnlyIndexSQL(indexName: string, schemaName?: string, concurrently = false): string {
  const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(schemaName) });
  return `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${indexName}" ON ${tableName} (${WORKFLOW_SNAPSHOT_STATUS_ONLY_INDEX_COLUMNS.join(', ')})`;
}

/**
 * Storage v2 index names share the long `<schema>_mastra_workflow_runs_` prefix, so a long
 * schema name would collapse them to one 63-byte identifier under plain truncation; hash instead.
 */
function runIndexName(schemaPrefix: string, baseName: string): string {
  return buildConstraintName({ baseName: `${schemaPrefix}${baseName}`, hashWhenTruncated: true });
}

/** Base name (before any schema prefix) of the expression index backing the threadId filter. */
const WORKFLOW_SNAPSHOT_THREAD_ID_INDEX = 'mastra_workflow_snapshot_threadid_idx';

/**
 * Schema-prefixed name of the threadId index (see workflowSnapshotStatusIndexName).
 *
 * Unlike the status index, truncation appends a collision hash: both index names share the
 * long `<schema>_mastra_workflow_snapshot_` prefix, so with a schema name of 37+ bytes plain
 * truncation collapses them to the same 63-byte identifier and `CREATE INDEX IF NOT EXISTS`
 * silently skips this index. The status index keeps plain truncation because its truncated
 * name already exists in deployed catalogs; this index is new and free to adopt the rule.
 * Exported for tests.
 */
export function workflowSnapshotThreadIdIndexName(schemaName?: string): string {
  return buildConstraintName({
    baseName: WORKFLOW_SNAPSHOT_THREAD_ID_INDEX,
    schemaName: schemaName && schemaName !== 'public' ? schemaName : undefined,
    hashWhenTruncated: true,
  });
}

/**
 * Expression extracting the thread id embedded in a snapshot (jsonb columns only). Mirrors
 * the canonical extraction in `@mastra/core` (`getSnapshotMemoryInfo`), which reads one of
 * two layouts:
 * 1. agentic-loop: `context.<suspended step>.suspendPayload.__streamState.messageList.memoryInfo.threadId`
 * 2. durable loop: `context.input.messageListState.memoryInfo.threadId`
 *
 * `jsonb_path_query_first(jsonb, jsonpath)` is IMMUTABLE, so the expression is valid in an
 * expression index. The WHERE clause in listWorkflowRuns() must use this exact expression
 * text so the planner can match it against the index. If the snapshot layout changes in
 * core, this expression must be updated in lockstep or it will wrongly exclude rows.
 */
export const WORKFLOW_SNAPSHOT_THREAD_ID_EXPR = `COALESCE(jsonb_path_query_first(snapshot, '$.context.* ? (@.status == "suspended").suspendPayload.__streamState.messageList.memoryInfo.threadId') #>> '{}', snapshot #>> '{context,input,messageListState,memoryInfo,threadId}')`;

/** Keys of the threadId expression index; see {@link WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS}. */
const WORKFLOW_SNAPSHOT_THREAD_ID_INDEX_COLUMNS = [`(${WORKFLOW_SNAPSHOT_THREAD_ID_EXPR})`];

/**
 * Expression index on the snapshot-embedded thread id so listWorkflowRuns() threadId filters
 * (Agent.listSuspendedRuns) can use an index instead of detoasting every snapshot.
 * See {@link workflowSnapshotStatusIndexSQL} for `concurrently`.
 */
function workflowSnapshotThreadIdIndexSQL(indexName: string, schemaName?: string, concurrently = false): string {
  const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(schemaName) });
  return `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${indexName}" ON ${tableName} (${WORKFLOW_SNAPSHOT_THREAD_ID_INDEX_COLUMNS.join(', ')})`;
}

/** Base name (before any schema prefix) of the index finding the `state-base` entries built on a run. */
const WORKFLOW_RUN_ENTRIES_STATE_BASE_INDEX = 'mastra_workflow_run_entries_state_base_idx';

/** The run a `state-base` entry builds on; `#detachStateChildren` must use these exact expressions. */
const STATE_BASE_INDEX_COLUMNS = [`(payload ->> 'workflowName')`, `(payload ->> 'runId')`];
const STATE_BASE_RUN_EXPR = STATE_BASE_INDEX_COLUMNS.join(', ');
/** Condition of the partial state-base index; see {@link WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS}. */
const STATE_BASE_INDEX_WHERE = `kind = 'state-base'`;

/**
 * Partial expression index finding the `state-base` entries built on a run, so deleting a run whose
 * state others build on doesn't scan every entry. See {@link workflowSnapshotStatusIndexSQL} for
 * `concurrently`.
 */
function stateBaseIndexSQL(indexName: string, schemaName?: string, concurrently = false): string {
  const tableName = getTableName({ indexName: TABLE_WORKFLOW_RUN_ENTRIES, schemaName: getSchemaName(schemaName) });
  return `CREATE INDEX ${concurrently ? 'CONCURRENTLY ' : ''}IF NOT EXISTS "${indexName}" ON ${tableName} (${STATE_BASE_RUN_EXPR}) WHERE ${STATE_BASE_INDEX_WHERE}`;
}

/**
 * An index the workflows domain creates on its own, in the shape the configured-index check
 * compares against (see {@link WorkflowsPG.createDefaultIndexes}).
 *
 * `handBuilt` marks the indexes init creates with its own statement instead of through
 * `createIndex()`, which builds plain-column indexes only. A configured index can never reproduce
 * one of those definitions, so a matching claim is satisfied by the built-in index instead.
 */
interface BuiltInIndexDefinition {
  name: string;
  table: string;
  columns: string[];
  where?: string;
  handBuilt?: boolean;
}

/**
 * Keys, method and predicate of an index definition, normalized so a configured index and a built-in
 * one can be compared by what they would create rather than by how the caller spelled it: quoting
 * and whitespace are dropped, unquoted identifiers compared case-insensitively the way Postgres
 * resolves them.
 *
 * `unique` is deliberately not part of the signature. A configured index replacing a built-in default
 * keeps its uniqueness (no default is unique, and the check above only guards against weakening a
 * unique index that already exists), and a name claimed by two different definitions is rejected on
 * its keys alone.
 */
function indexDefinitionSignature(definition: {
  table: string;
  columns: string[];
  method?: string;
  opclass?: string;
  where?: string;
}): string {
  const normalize = (value: string) => value.replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return JSON.stringify([
    normalize(definition.table),
    (definition.method ?? 'btree').toLowerCase(),
    definition.columns.map(normalize),
    definition.opclass ? normalize(definition.opclass) : '',
    definition.where ? normalize(definition.where) : '',
  ]);
}

/**
 * The summary snapshot `listWorkflowRuns({ summary: true })` returns, built from the jsonb
 * expression `state` (a v1 snapshot or a storage v2 header): `status` and `timestamp` when set,
 * and `parentWorkflow` with only its `workflowId` and `runId` when both are non-empty strings.
 * Only these paths are read, so `context` is never sent.
 *
 * `OFFSET 0` keeps the planner from inlining `state` at each use, so an expression such as the
 * legacy text column's sanitizing cast runs once per row, and `jsonb_to_record` reads the fields
 * in one pass. A `state` that isn't an object (`jsonb_to_record` throws on one) lists as `{}`.
 */
function summarySnapshotSql(state: string): string {
  const parent = `r."parentWorkflow"`;
  const hasParent = `jsonb_typeof(${parent} -> 'workflowId') = 'string' AND jsonb_typeof(${parent} -> 'runId') = 'string'
      AND ${parent} ->> 'workflowId' <> '' AND ${parent} ->> 'runId' <> ''`;
  return `(SELECT jsonb_strip_nulls(jsonb_build_object(
      'status', r.status,
      'timestamp', r."timestamp",
      'parentWorkflow', CASE WHEN ${hasParent}
        THEN jsonb_build_object('workflowId', ${parent} -> 'workflowId', 'runId', ${parent} -> 'runId') END))
    FROM (SELECT ${state} AS state OFFSET 0) AS summary_source,
      jsonb_to_record(CASE WHEN jsonb_typeof(summary_source.state) = 'object' THEN summary_source.state END)
        AS r(status jsonb, "timestamp" jsonb, "parentWorkflow" jsonb))`;
}

/** A storage v2 entry as written: one element of the jsonb array the write statements unpack. */
interface EntryInput {
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: unknown;
  /** A `step` entry without a payload: `appendEntriesSql` copies the step's stored one, marked continued. */
  continued?: true;
}

/** A storage v2 entry as read back by `#entriesSql`, `#stateEntriesSql` or `loadWorkflowRunSteps`. */
interface EntryRow {
  seq: number;
  /** A step entry's `firstSeq` (see `latestStepResults`); null for other entries. */
  first_seq?: number | null;
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload: unknown;
  /** The payload was undefined when written (SQL NULL), as opposed to JSON null. */
  absent: boolean;
  /** Read in summary mode, and `payload` is the step's summary. */
  summarized?: boolean;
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
 * Rows `e(elem, ord)` of the jsonb array parameter `param` of {@link EntryInput}, and the
 * entry columns they insert. `elem -> 'payload'` keeps a JSON null apart from an undefined
 * payload (dropped by `JSON.stringify`), which becomes SQL NULL.
 */
const entryRows = (param: string) => `jsonb_array_elements(${param}::jsonb) WITH ORDINALITY AS e(elem, ord)`;
const ENTRY_VALUES = `e.elem ->> 'kind', e.elem ->> 'step_id', e.elem -> 'payload'`;

/**
 * The storage v2 runs table as this adapter creates it: core's columns plus `step_graph`, which keeps
 * the header's `serializedStepGraph` out of the `header` value. Every write changes the header, and
 * Postgres stores a changed jsonb value again in full, so a graph inside it was rewritten (and its
 * TOAST chunks with it) on every step (#32427). Core's shared schema doesn't declare the column, so
 * `init()` adds it to new and existing tables alike.
 */
const RUNS_COLUMNS: Record<string, StorageColumn> = {
  ...WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS[TABLE_WORKFLOW_RUNS].columns,
  step_graph: { type: 'jsonb', nullable: true },
};

/** The columns this adapter creates a storage v2 run table with: {@link RUNS_COLUMNS} for the runs table. */
function journalTableColumns(tableName: string, columns: Record<string, StorageColumn>): Record<string, StorageColumn> {
  return tableName === TABLE_WORKFLOW_RUNS ? RUNS_COLUMNS : columns;
}

/**
 * The graph the `step_graph` column of the run row `alias` puts back into its header, or NULL to keep
 * the header's own. The header's own wins when it's a non-empty array (a row written before the
 * column existed, or by an older `@mastra/pg` during a rolling deploy) and when the column is null.
 */
function storedStepGraphSql(alias: string): string {
  const own = `${alias}.header -> 'serializedStepGraph'`;
  return `CASE WHEN jsonb_typeof(${own}) = 'array' AND ${own} <> '[]'::jsonb THEN NULL ELSE ${alias}.step_graph END`;
}

/**
 * The header of the run row `alias` with its step graph put back (see {@link storedStepGraphSql}).
 * Every read of a header goes through this or through `storedStepGraphSql`, so callers get the
 * `WorkflowRunHeader` they wrote.
 */
function storedHeaderSql(alias: string): string {
  // `jsonb_set` returns NULL for a NULL value, which keeps the header as stored.
  return `COALESCE(jsonb_set(${alias}.header, '{serializedStepGraph}', ${storedStepGraphSql(alias)}), ${alias}.header)`;
}

/**
 * `header`, read raw from the row, with the graph {@link storedStepGraphSql} returned for that row
 * put back. For statements that return a header the caller patched in JS rather than read.
 */
function withStoredStepGraph(header: WorkflowRunHeader, stepGraph: unknown): WorkflowRunHeader {
  if (stepGraph === null) return header;
  return { ...header, serializedStepGraph: stepGraph as WorkflowRunHeader['serializedStepGraph'] };
}

/**
 * A header as a write stores it: `serializedStepGraph` replaced by `[]`, and the graph as the JSON
 * for the `step_graph` column (null when the header has none, which keeps the stored column). The
 * placeholder is there for an older `@mastra/pg` reading the row during a rolling deploy: core
 * iterates the graph, and a missing one throws where an empty one doesn't.
 */
function storedHeader(header: WorkflowRunHeader): { header: string; stepGraph: string | null } {
  if (header.serializedStepGraph === undefined) return { header: toPgJson(header), stepGraph: null };
  return {
    header: toPgJson({ ...header, serializedStepGraph: [] }),
    stepGraph: toPgJson(header.serializedStepGraph),
  };
}

/** The state columns of a storage v2 run row (`StoredStateColumns`). */
const STATE_COLUMNS = `"stateSeq", "statePatchCount", "statePatchBytes", "stateBytes"`;
/** The columns of a `StoredWorkflowRunHeader`, from the run row `r`. */
const HEADER_COLUMNS = `${storedHeaderSql('r')} AS header, "lastSeq", "startStateSeq", "runToken", ${STATE_COLUMNS}`;

/**
 * The parameters `stateColumnsSet` and `stateColumnsValues` take for a write's `StateColumnsWrite`:
 * its `reset` (null when the write has no state entry), `stateBytes`, and patch count and bytes.
 */
function stateColumnsParams(write: StateColumnsWrite | undefined): unknown[] {
  return [write?.reset ?? null, write?.stateBytes ?? null, write?.patchCount ?? 0, write?.patchBytes ?? 0];
}

/**
 * SET clauses applying a write to the state columns of the run row `r`, as `applyStateColumnsWrite`
 * does. `params` hold `stateColumnsParams`; `lastSeq` is the row's new `lastSeq`.
 */
function stateColumnsSet(lastSeq: string, [reset, stateBytes, patchCount, patchBytes]: string[]): string {
  return `"stateSeq" = CASE WHEN ${reset}::boolean IS NULL THEN r."stateSeq" ELSE ${lastSeq} END,
    "statePatchCount" = CASE WHEN ${reset}::boolean THEN 0 ELSE r."statePatchCount" END + ${patchCount}::int,
    "statePatchBytes" = CASE WHEN ${reset}::boolean THEN 0 ELSE r."statePatchBytes" END + ${patchBytes}::int,
    "stateBytes" = CASE WHEN ${reset}::boolean THEN ${stateBytes}::int ELSE r."stateBytes" END`;
}

/** The {@link STATE_COLUMNS} values of a new run row, as `stateColumnsSet` would set them. */
function stateColumnsValues(lastSeq: string, [reset, stateBytes, patchCount, patchBytes]: string[]): string {
  return `CASE WHEN ${reset}::boolean IS NULL THEN 0 ELSE ${lastSeq} END, ${patchCount}::int, ${patchBytes}::int,
    CASE WHEN ${reset}::boolean THEN ${stateBytes}::int END`;
}

/** The `stateColumnsParams` positions of `#upsertHeaderSql`. */
const UPSERT_STATE_PARAMS = ['$12', '$13', '$14', '$15'];

/** What a header-less append returns: the run's new `lastSeq`, run token and state columns. */
type AppendedRow = { lastSeq: number; runToken: string } & StoredStateColumns;

/** An append under the run's lock: with a header patch, whether it applied and the header after the write. */
type LockedAppendRow = AppendedRow & { headerApplied?: boolean; header?: WorkflowRunHeader };

/** What `#appendStatement` builds a header-less append from. */
type AppendStatementArgs = {
  workflowName: string;
  runId: string;
  entries: EntryInput[];
  write: StateColumnsWrite | undefined;
  requestContext?: Record<string, any>;
  startStateSeq?: number;
  expected?: WorkflowRunStatus[];
  patchedHeader?: WorkflowRunHeader;
  returnHeader?: boolean;
};

/** A header-less append's CTEs, the last named `h`, and its serialized values. */
type AppendStatement = { ctes: string; values: unknown[] };

/**
 * `tx` options of a transaction whose statements sent before `BEGIN` is confirmed (its first
 * flight) only read or lock, so `BEGIN` may travel with them on a pipelined connection.
 */
const READ_ONLY_UNTIL_BEGIN: TxOptions = { readOnlyUntilBegin: true };

/** A stored `requestContext` to merge into, as `#appendWithoutHeader`'s SQL takes it: `{}` unless it's an object. */
function objectOrEmpty(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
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

/** What `#readGuardedSteps` reads under the run's lock. */
type GuardedRead = {
  entries: EntryRow[];
  continued: { status?: unknown; metadata?: Record<string, any> | null; object: boolean; patched: boolean } | null;
};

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

/**
 * Sets `key` as an own property, so a step id such as `__proto__` stays a key of the record
 * rather than setting its prototype.
 */
function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A stored step result marked continued, as the append statement marks a copied entry. */
function markedContinued(stored: StepResult<any, any, any, any>): StepResult<any, any, any, any> {
  return { ...stored, metadata: { ...stored.metadata, __continuationStarted: true } };
}

/** The entries of {@link EntryRow} rows; an undefined payload reads back as undefined, as in v1. */
function toEntries(rows: EntryRow[]): WorkflowRunEntry[] {
  return rows.map((row): WorkflowRunEntry => {
    const payload = row.absent ? undefined : restoreToolArgsOrder(row.payload);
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
 * The CTEs of an append that follow the run row CTE `h` (the run's new `lastSeq`; no row when the
 * write is rejected): `e` inserts the entries, the jsonb array `entriesParam` (`countParam` of
 * them), after the run's previous `lastSeq`, and `d` deletes the earlier `step` and `step-patch`
 * entries of each step the write adds a `step` entry for, which that entry replaces. The new entry's
 * `first_seq` is the first-write position of the entries it replaces. `$1` and `$2` are the run's
 * workflow name and run id.
 *
 * `d` joins `h`, so it locks entry rows only after `h` has locked the run row, the order every write
 * takes. Both read the entries as of the statement's snapshot, so a write that commits while this
 * one waits for the run row lock isn't seen: its entries for a step stay, under this write's `seq`,
 * where reads ignore them, until the step's next write deletes them (taking its position from them).
 * A read bounded at a seq at or past such a leftover returns the step's stale result, which the
 * `loadWorkflowRunSteps` contract allows (see `WorkflowsStorage.loadWorkflowRunSteps`).
 *
 * A `continued` entry takes the payload of the step's latest stored `step` entry with
 * `metadata.__continuationStarted` set, so that result never leaves the database. Like
 * `markedContinued`, a `metadata` that isn't an object (absent or null on a row an older worker
 * wrote) counts as `{}`. The select sees the statement's snapshot, so it reads that entry although
 * `d` deletes it.
 */
function appendEntriesSql(entriesTable: string, countParam: string, entriesParam: string): string {
  return `e AS (
      INSERT INTO ${entriesTable} (workflow_name, run_id, seq, kind, step_id, payload, first_seq)
      SELECT $1, $2, h."lastSeq" - ${countParam}::int + e.ord, e.elem ->> 'kind', e.elem ->> 'step_id',
        CASE WHEN (e.elem ->> 'continued')::boolean THEN (
          SELECT jsonb_set(o.payload, '{metadata}',
            CASE WHEN jsonb_typeof(o.payload -> 'metadata') = 'object' THEN o.payload -> 'metadata' ELSE '{}'::jsonb END
              || '{"__continuationStarted": true}'::jsonb
          ) FROM ${entriesTable} o
          WHERE o.workflow_name = $1 AND o.run_id = $2 AND o.kind = 'step' AND o.step_id = e.elem ->> 'step_id'
          ORDER BY o.seq DESC LIMIT 1
        ) ELSE e.elem -> 'payload' END,
        CASE WHEN e.elem ->> 'kind' = 'step' THEN (
          SELECT MIN(COALESCE(o.first_seq, o.seq)) FROM ${entriesTable} o
          WHERE o.workflow_name = $1 AND o.run_id = $2 AND o.kind = 'step' AND o.step_id = e.elem ->> 'step_id'
        ) END
      FROM h, ${entryRows(entriesParam)}
    ),
    d AS (
      DELETE FROM ${entriesTable} o USING h
      WHERE o.workflow_name = $1 AND o.run_id = $2 AND o.kind IN ('step', 'step-patch')
        AND o.step_id IN (SELECT e.elem ->> 'step_id' FROM ${entryRows(entriesParam)} WHERE e.elem ->> 'kind' = 'step')
    )`;
}

export class WorkflowsPG extends WorkflowsStorage {
  #db: PgDB;
  #schema: string;
  #skipDefaultIndexes?: boolean;
  #indexes?: CreateIndexOptions[];
  /**
   * Which names initialization resolved to a configured index (see {@link #reconcileConfiguredIndexes}),
   * filled in by {@link createDefaultIndexes} so {@link createCustomIndexes} skips the configured
   * indexes reconciliation already satisfied.
   */
  #reconciledIndexes?: { skipBuiltIn: Set<string>; skipConfigured: Set<string> };

  /** Tables managed by this domain */
  static readonly MANAGED_TABLES = [TABLE_WORKFLOW_SNAPSHOT, TABLE_WORKFLOW_RUNS, TABLE_WORKFLOW_RUN_ENTRIES] as const;

  /**
   * Workflow run snapshots accumulate as runs execute. Anchored on the
   * timezone-aware `updatedAtZ` mirror column (last activity) so suspended or
   * long-running runs are not pruned by start age.
   *
   * Run ownership rows are anchored on `updatedAt` (epoch ms), which every
   * claim, renewal and release refreshes, so a live execution's row is never
   * older than its renew interval.
   */
  static override readonly retentionTables: RetentionTablesDescriptor = {
    workflowSnapshot: { table: TABLE_WORKFLOW_SNAPSHOT, column: 'updatedAtZ', indexed: true },
    runOwnership: { table: TABLE_WORKFLOW_RUN_OWNERS, column: 'updatedAt', indexed: true, anchorType: 'epoch-ms' },
  };

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes, indexes } = resolvePgConfig(config);
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#schema = schemaName || 'public';
    this.#skipDefaultIndexes = skipDefaultIndexes;
    // Filter indexes to only those for tables managed by this domain
    this.#indexes = indexes?.filter(idx => (WorkflowsPG.MANAGED_TABLES as readonly string[]).includes(idx.table));
  }

  supportsConcurrentUpdates(): boolean {
    return true;
  }

  supportsGuardedSnapshotWrites(): boolean {
    return true;
  }

  /** SQL for a snapshot's status. Legacy json/text columns can hold escapes that fail a jsonb cast (#11563). */
  async #statusExpression(column: string): Promise<string> {
    return this.#snapshotFieldExpression(column, 'status');
  }

  async #snapshotFieldExpression(column: string, field: 'status' | 'guardedOnlySnapshotId'): Promise<string> {
    return `${await this.#snapshotJsonExpression(column)} ->> '${field}'`;
  }

  async #snapshotJsonExpression(column: string): Promise<string> {
    const snapshotType = await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, 'snapshot');
    return snapshotType === 'jsonb'
      ? column
      : `regexp_replace(${column}::text, '\\\\u(0000|[Dd][89A-Fa-f][0-9A-Fa-f]{2})', '', 'g')::jsonb`;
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
      createdAt: new Date(row.createdAtZ || (row.createdAt as string)),
      updatedAt: new Date(row.updatedAtZ || (row.updatedAt as string)),
    };
  }

  static getDefaultIndexDefs(schemaPrefix: string): CreateIndexOptions[] {
    return normalizeDefaultIndexNames([
      {
        name: `${schemaPrefix}mastra_workflow_snapshot_name_createdat_idx`,
        table: TABLE_WORKFLOW_SNAPSHOT,
        columns: ['workflow_name', 'createdAt DESC'],
      },
      // The listing also filters on `resourceId` alone, which the workflow_name-leading index
      // above cannot narrow.
      {
        name: `${schemaPrefix}mastra_workflow_snapshot_resourceid_createdat_idx`,
        table: TABLE_WORKFLOW_SNAPSHOT,
        columns: ['resourceId', 'createdAt DESC'],
      },
      // Storage v2 runs: the same listing, resource and status indexes as v1, on plain columns.
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_runs_name_createdat_idx'),
        table: TABLE_WORKFLOW_RUNS,
        columns: ['workflow_name', 'createdAt DESC'],
      },
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_runs_resourceid_createdat_idx'),
        table: TABLE_WORKFLOW_RUNS,
        columns: ['resourceId', 'createdAt DESC'],
      },
      // `status` leads so a status filter with no workflow name can use the index; the
      // workflow+status index below is keyed on workflow_name first.
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_runs_status_createdat_idx'),
        table: TABLE_WORKFLOW_RUNS,
        columns: ['status', 'createdAt DESC'],
      },
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_runs_name_status_createdat_idx'),
        table: TABLE_WORKFLOW_RUNS,
        columns: ['workflow_name', 'status', 'createdAt DESC'],
      },
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_runs_threadid_idx'),
        table: TABLE_WORKFLOW_RUNS,
        columns: ['threadId'],
      },
      // Backs the latest-entry-per-step read.
      {
        name: runIndexName(schemaPrefix, 'mastra_workflow_run_entries_step_idx'),
        table: TABLE_WORKFLOW_RUN_ENTRIES,
        columns: ['workflow_name', 'run_id', 'kind', 'step_id', 'seq'],
      },
    ]);
  }

  /**
   * Returns all DDL statements for this domain: table with unique constraint.
   * Used by exportSchemas to produce a complete, reproducible schema export.
   */
  static getExportDDL(schemaName?: string): string[] {
    const statements: string[] = [];
    const parsedSchema = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsedSchema && parsedSchema !== 'public' ? `${parsedSchema}_` : '';

    // Table (includes the UNIQUE constraint on workflow_name, run_id via generateTableSQL)
    statements.push(
      generateTableSQL({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT],
        schemaName,
        includeAllConstraints: true,
      }),
    );

    for (const [tableName, config] of Object.entries(WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS)) {
      statements.push(
        generateTableSQL({
          tableName: tableName as TABLE_NAMES,
          schema: journalTableColumns(tableName, config.columns),
          schemaName,
          compositePrimaryKey: config.compositePrimaryKey,
          includeAllConstraints: true,
        }),
      );
    }
    // `CREATE TABLE IF NOT EXISTS` skips a runs table created before `step_graph` existed, and with
    // `disableInit` nothing else adds the column.
    const runsTable = dbGetTableName({ indexName: TABLE_WORKFLOW_RUNS, schemaName: dbGetSchemaName(schemaName) });
    statements.push(`ALTER TABLE ${runsTable} ADD COLUMN IF NOT EXISTS "step_graph" JSONB;`);

    for (const idx of WorkflowsPG.getDefaultIndexDefs(schemaPrefix)) {
      statements.push(generateIndexSQL(idx, schemaName));
    }

    statements.push(`${workflowSnapshotStatusIndexSQL(workflowSnapshotStatusIndexName(parsedSchema), schemaName)};`);
    statements.push(
      `${workflowSnapshotStatusOnlyIndexSQL(workflowSnapshotStatusOnlyIndexName(parsedSchema), schemaName)};`,
    );
    statements.push(
      `${workflowSnapshotThreadIdIndexSQL(workflowSnapshotThreadIdIndexName(parsedSchema), schemaName)};`,
    );
    statements.push(
      `${stateBaseIndexSQL(runIndexName(schemaPrefix, WORKFLOW_RUN_ENTRIES_STATE_BASE_INDEX), schemaName)};`,
    );

    statements.push(
      generateTableSQL({
        tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
        schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
        schemaName,
        includeAllConstraints: true,
      }),
    );

    return statements;
  }

  /**
   * Returns default index definitions for the workflows domain tables.
   */
  getDefaultIndexDefinitions(): CreateIndexOptions[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    return WorkflowsPG.getDefaultIndexDefs(schemaPrefix);
  }

  /**
   * Creates default indexes for optimal query performance, after reconciling them with configured
   * indexes that resolve to the same name.
   *
   * The reconciliation has to happen before either index is created: `createIndex()` accepts a valid
   * index that already carries the configured name as success, so a configured `unique: true` index
   * under a default name would otherwise be silently replaced by the non-unique default and the
   * uniqueness the caller asked for would never be enforced.
   */
  async createDefaultIndexes(): Promise<void> {
    if (this.#skipDefaultIndexes) return;

    // Read the snapshot column type up front: the expression indexes below are jsonb-only, and a
    // configured index can only collide with one of them when that index is actually built.
    const snapshotType = await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, 'snapshot');
    const snapshotIsJsonb = snapshotType === 'jsonb';

    const defaults = this.getDefaultIndexDefinitions();
    this.#reconciledIndexes = this.#reconcileConfiguredIndexes([
      ...defaults,
      ...this.#handBuiltIndexDefinitions(snapshotIsJsonb),
    ]);
    const { skipBuiltIn } = this.#reconciledIndexes;

    for (const indexDef of defaults) {
      if (skipBuiltIn.has(indexDef.name)) continue;
      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${indexDef.name}:`, error);
      }
    }

    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    const stateBaseIndexName = runIndexName(schemaPrefix, WORKFLOW_RUN_ENTRIES_STATE_BASE_INDEX);
    if (!skipBuiltIn.has(stateBaseIndexName)) {
      try {
        await this.#db.createIndexFromStatement(
          stateBaseIndexName,
          stateBaseIndexSQL(stateBaseIndexName, this.#schema, true),
        );
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${stateBaseIndexName}:`, error);
      }
    }

    // Expression index backing the status filter in listWorkflowRuns(). Only valid on jsonb
    // columns — legacy json/text snapshot columns still go through the sanitizing regexp,
    // which cannot use an index anyway. The status-only index below shares the jsonb guard.
    if (!snapshotIsJsonb) return;

    const concurrently = !this.#db.isTableCreatedInThisInit(TABLE_WORKFLOW_SNAPSHOT);
    const indexName = workflowSnapshotStatusIndexName(this.#schema);
    if (!skipBuiltIn.has(indexName)) {
      try {
        await this.#db.createIndexFromStatement(
          indexName,
          workflowSnapshotStatusIndexSQL(indexName, this.#schema, concurrently),
        );
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${indexName}:`, error);
      }
    }

    // Expression index backing a status filter with no workflow name — the index above leads
    // with `workflow_name`, so it cannot serve that filter. jsonb only, like the status index.
    const statusOnlyIndexName = workflowSnapshotStatusOnlyIndexName(this.#schema);
    if (!skipBuiltIn.has(statusOnlyIndexName)) {
      try {
        await this.#db.createIndexFromStatement(
          statusOnlyIndexName,
          workflowSnapshotStatusOnlyIndexSQL(statusOnlyIndexName, this.#schema, concurrently),
        );
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${statusOnlyIndexName}:`, error);
      }
    }

    // Expression index backing the threadId filter in listWorkflowRuns() — jsonb only, like
    // the status index above.
    const threadIdIndexName = workflowSnapshotThreadIdIndexName(this.#schema);
    if (!skipBuiltIn.has(threadIdIndexName)) {
      try {
        await this.#db.createIndexFromStatement(
          threadIdIndexName,
          workflowSnapshotThreadIdIndexSQL(threadIdIndexName, this.#schema, concurrently),
        );
      } catch (error) {
        this.logger?.warn?.(`Failed to create index ${threadIdIndexName}:`, error);
      }
    }
  }

  /**
   * The index statements {@link createDefaultIndexes} writes by hand rather than through
   * {@link getDefaultIndexDefinitions}, as definitions a configured index can be compared against.
   */
  #handBuiltIndexDefinitions(snapshotIsJsonb: boolean): BuiltInIndexDefinition[] {
    const schemaPrefix = this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    const definitions: BuiltInIndexDefinition[] = [
      {
        name: runIndexName(schemaPrefix, WORKFLOW_RUN_ENTRIES_STATE_BASE_INDEX),
        table: TABLE_WORKFLOW_RUN_ENTRIES,
        columns: STATE_BASE_INDEX_COLUMNS,
        where: STATE_BASE_INDEX_WHERE,
        handBuilt: true,
      },
    ];

    if (!snapshotIsJsonb) return definitions;

    definitions.push(
      {
        name: workflowSnapshotStatusIndexName(this.#schema),
        table: TABLE_WORKFLOW_SNAPSHOT,
        columns: WORKFLOW_SNAPSHOT_STATUS_INDEX_COLUMNS,
        handBuilt: true,
      },
      {
        name: workflowSnapshotStatusOnlyIndexName(this.#schema),
        table: TABLE_WORKFLOW_SNAPSHOT,
        columns: WORKFLOW_SNAPSHOT_STATUS_ONLY_INDEX_COLUMNS,
        handBuilt: true,
      },
      {
        name: workflowSnapshotThreadIdIndexName(this.#schema),
        table: TABLE_WORKFLOW_SNAPSHOT,
        columns: WORKFLOW_SNAPSHOT_THREAD_ID_INDEX_COLUMNS,
        handBuilt: true,
      },
    );

    return definitions;
  }

  /**
   * Decides which index each name resolves to, and refuses configuration that cannot be resolved
   * without guessing. Returns the built-in names to skip and the configured names to skip.
   *
   * A configured index whose final name matches a built-in index is reconciled by comparing the two
   * definitions:
   *
   * - Same keys, method and predicate, plain built-in: the configured definition wins, uniqueness
   *   included, so the default is skipped and `createCustomIndexes()` creates the configured index.
   * - Same definition, built-in written as a statement of its own: that statement cannot carry
   *   uniqueness, so the configured index is skipped and the built-in one — which is the same index —
   *   is created instead. A configured `unique: true` under such a name throws, because nothing can
   *   enforce it.
   * - Different definitions: the name is ambiguous, so they throw before either index is created
   *   rather than letting initialization pick one silently.
   *
   * Configured names that match no built-in index are left to {@link createCustomIndexes}.
   */
  #reconcileConfiguredIndexes(builtIns: BuiltInIndexDefinition[]): {
    skipBuiltIn: Set<string>;
    skipConfigured: Set<string>;
  } {
    const skipBuiltIn = new Set<string>();
    const skipConfigured = new Set<string>();
    if (!this.#indexes?.length) return { skipBuiltIn, skipConfigured };

    // Names are matched verbatim: createIndex() quotes the configured name, so Postgres stores that
    // spelling and a differently-cased name addresses a different index instead of colliding with
    // the built-in one.
    const configured = new Map(this.#indexes.map(indexDef => [indexDef.name, indexDef]));

    for (const builtIn of builtIns) {
      const custom = configured.get(builtIn.name);
      if (!custom) continue;

      const describe = (columns: string[], where?: string) =>
        `(${columns.join(', ')})${where ? ` WHERE ${where}` : ''}`;
      const matches = indexDefinitionSignature(custom) === indexDefinitionSignature(builtIn);

      if (!matches) {
        throw new MastraError({
          id: createStorageErrorId('PG', 'WORKFLOW_INDEX_RECONCILE', 'CONFLICT'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          text:
            `Configured index "${builtIn.name}" on ${builtIn.table} does not match the index @mastra/pg initializes ` +
            `under that name: the built-in definition is ${describe(builtIn.columns, builtIn.where)}, the configured ` +
            `definition is ${describe(custom.columns, custom.where)}. Initialization cannot tell which index to create ` +
            `and created neither. Give the configured index a different name, or configure the built-in definition.`,
          details: {
            indexName: builtIn.name,
            tableName: builtIn.table,
            builtInDefinition: describe(builtIn.columns, builtIn.where),
            configuredDefinition: describe(custom.columns, custom.where),
          },
        });
      }

      if (builtIn.handBuilt) {
        if (custom.unique) {
          throw new MastraError({
            id: createStorageErrorId('PG', 'WORKFLOW_UNIQUE_INDEX', 'RESERVED_NAME'),
            domain: ErrorDomain.STORAGE,
            category: ErrorCategory.THIRD_PARTY,
            text:
              `Configured unique index "${builtIn.name}" on ${builtIn.table} reuses the name of @mastra/pg's own ` +
              `${describe(builtIn.columns, builtIn.where)} index, which initialization creates with a statement of its ` +
              `own and cannot make unique. Initialization created neither index. Give the configured index a different ` +
              `name, or drop the uniqueness requirement.`,
            details: {
              indexName: builtIn.name,
              tableName: builtIn.table,
              builtInDefinition: describe(builtIn.columns, builtIn.where),
            },
          });
        }

        // The built-in statement creates exactly the configured definition, so it stays and the
        // configured index is not created a second time under the same name.
        skipConfigured.add(builtIn.name);
        continue;
      }

      skipBuiltIn.add(builtIn.name);
    }

    return { skipBuiltIn, skipConfigured };
  }

  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_WORKFLOW_SNAPSHOT, schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT] });
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_SNAPSHOT,
      schema: TABLE_SCHEMAS[TABLE_WORKFLOW_SNAPSHOT],
      ifNotExists: ['resourceId'],
    });
    await this.#db.createTable({
      tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES,
      schema: RUN_FENCING_TABLE_SCHEMAS[TABLE_WORKFLOW_RUN_OWNERS],
    });
    for (const [tableName, config] of Object.entries(WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS)) {
      await this.#db.createTable({
        tableName: tableName as TABLE_NAMES,
        schema: journalTableColumns(tableName, config.columns),
        compositePrimaryKey: config.compositePrimaryKey,
      });
    }
    // Runs tables created by @mastra/pg 1.36.0-alpha.0 lack the state columns, and earlier ones lack `step_graph`.
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES,
      schema: RUNS_COLUMNS,
      ifNotExists: ['stateSeq', 'statePatchCount', 'statePatchBytes', 'stateBytes', 'step_graph'],
    });
    await this.#db.alterTable({
      tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES,
      schema: WORKFLOW_RUN_JOURNAL_TABLE_CONFIGS[TABLE_WORKFLOW_RUN_ENTRIES].columns,
      ifNotExists: ['first_seq'],
    });
    await this.createDefaultIndexes();
    await this.createCustomIndexes();
  }

  /**
   * Lazily ensures a btree index exists on each configured policy's retention
   * anchor column so age-based `prune()` deletes stay fast on large tables.
   * Called from the prune path (not init) so only deployments that configure
   * retention pay the index's write/disk overhead. Best-effort: failures are
   * logged and pruning proceeds (correct, just slower).
   * Created even with `skipDefaultIndexes` — retention is an explicit opt-in,
   * so its supporting index is not part of the default index set.
   */
  private async ensureRetentionIndexes(policies: Record<string, TableRetentionPolicy>): Promise<void> {
    const prefix = this.#schema && this.#schema !== 'public' ? `${schemaNamePrefix(this.#schema)}_` : '';
    for (const [key, entry] of Object.entries(WorkflowsPG.retentionTables)) {
      if (!entry.indexed || !policies[key]) continue;
      try {
        await this.#db.ensureIndex({
          indexName: `${prefix}mastra_${key}_retention_idx`,
          tableName: entry.table as TABLE_NAMES,
          column: entry.column,
        });
      } catch (error) {
        this.logger?.warn?.(`Failed to create retention index for ${entry.table}:`, error);
      }
    }
    if (!policies.workflowSnapshot) return;
    try {
      await this.#db.ensureIndex({
        indexName: `${prefix}mastra_workflow_runs_retention_idx`,
        tableName: TABLE_WORKFLOW_RUNS,
        column: 'updatedAtZ',
      });
    } catch (error) {
      this.logger?.warn?.(`Failed to create retention index for ${TABLE_WORKFLOW_RUNS}:`, error);
    }
  }

  /**
   * Delete workflow runs and run ownership rows older than their policy's `maxAge`, batched.
   * The `workflowSnapshot` policy covers both storage versions: storage v2 runs are pruned by
   * their header's last write, together with their entries.
   */
  async prune(policies: Record<string, TableRetentionPolicy>, options?: PruneOptions): Promise<PruneResult[]> {
    await this.ensureRetentionIndexes(policies);
    const targets = resolveTargets({
      policies,
      descriptor: WorkflowsPG.retentionTables,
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
      deleteBatch: (target, cutoff, limit) =>
        target.table === TABLE_WORKFLOW_RUNS ? this.#pruneRunsBatch(cutoff, limit) : undefined,
    });
  }

  /**
   * Deletes up to `limit` aged storage v2 runs, header and entries together, first detaching the
   * runs whose state others build on (see `#detachStateChildren`).
   */
  async #pruneRunsBatch(cutoff: Date | number, limit: number): Promise<number> {
    return this.#db.client.tx(async t => {
      const doomed = await t.manyOrNone<{ workflow_name: string; run_id: string; stateShared: boolean }>(
        `SELECT workflow_name, run_id, "stateShared" FROM ${this.#runsTable()}
         WHERE "updatedAtZ" < $1
         ORDER BY "updatedAtZ"
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [cutoff, limit],
      );
      if (!doomed.length) return 0;
      for (const run of doomed) {
        if (run.stateShared) await this.#detachStateChildren(t, run.workflow_name, run.run_id);
      }
      const result = await t.query(
        `WITH doomed AS (
           SELECT * FROM unnest($1::text[], $2::text[]) AS d(workflow_name, run_id)
         ), entries AS (
           DELETE FROM ${this.#entriesTable()} e USING doomed d
           WHERE e.workflow_name = d.workflow_name AND e.run_id = d.run_id
         )
         DELETE FROM ${this.#runsTable()} r USING doomed d
         WHERE r.workflow_name = d.workflow_name AND r.run_id = d.run_id`,
        [doomed.map(run => run.workflow_name), doomed.map(run => run.run_id)],
      );
      return result.rowCount ?? 0;
    });
  }

  /**
   * Creates custom user-defined indexes for this domain's tables.
   *
   * Non-unique indexes keep the warn-and-continue behavior their callers rely on: they are
   * performance hints, and a failed build must not keep an application from starting. A configured
   * `unique: true` index is a data-integrity contract instead, so it fails loudly when it cannot be
   * enforced.
   */
  async createCustomIndexes(): Promise<void> {
    if (!this.#indexes || this.#indexes.length === 0) {
      return;
    }

    // Names reconciliation resolved to a built-in index are not created again here.
    const skipConfigured = this.#reconciledIndexes?.skipConfigured;

    for (const indexDef of this.#indexes) {
      if (skipConfigured?.has(indexDef.name)) continue;

      if (indexDef.unique) {
        await this.#db.createIndex(indexDef);
        await this.#assertUniqueIndex(indexDef);
        continue;
      }

      try {
        await this.#db.createIndex(indexDef);
      } catch (error) {
        // Log but continue - indexes are performance optimizations
        this.logger?.warn?.(`Failed to create custom index ${indexDef.name}:`, error);
      }
    }
  }

  /**
   * Reads a configured unique index back from the catalog and fails if the database does not hold a
   * valid unique index under that name.
   *
   * `buildIndex()` treats any valid relation carrying the index's name as a successful build without
   * comparing its definition, so a non-unique index left behind by an earlier initialization — or by
   * a version of this storage that created the default first — would otherwise satisfy a
   * `unique: true` configuration while duplicates keep being accepted. Nothing is dropped or
   * rebuilt here: a non-unique index under the configured name is a state only an operator can
   * resolve, and the error says how.
   */
  async #assertUniqueIndex(indexDef: CreateIndexOptions): Promise<void> {
    const row = await this.#db.client.oneOrNone<{ is_unique: boolean; is_valid: boolean; definition: string }>(
      `SELECT i.indisunique AS is_unique, i.indisvalid AS is_valid, pg_get_indexdef(i.indexrelid) AS definition
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_index i ON i.indexrelid = c.oid
        WHERE c.relname = $1 AND n.nspname = $2`,
      [indexDef.name, this.#schema],
    );

    if (row?.is_unique && row.is_valid) return;

    const actual = !row
      ? 'no index with that name'
      : row.is_unique
        ? 'an invalid index'
        : `the non-unique index ${row.definition}`;

    throw new MastraError({
      id: createStorageErrorId('PG', 'WORKFLOW_UNIQUE_INDEX', 'NOT_UNIQUE'),
      domain: ErrorDomain.STORAGE,
      category: ErrorCategory.THIRD_PARTY,
      text:
        `Configured unique index "${indexDef.name}" on ${indexDef.table} exists as ${actual}, so uniqueness is not ` +
        `enforced. @mastra/pg never drops or rebuilds an index on its own. Inspect the table for duplicate keys and ` +
        `remove them (or drop that index instead), then drop "${indexDef.name}" by its actual name during a ` +
        `maintenance window and initialize again to create the unique index.`,
      details: {
        indexName: indexDef.name,
        tableName: indexDef.table,
        isUnique: row ? row.is_unique : null,
        isValid: row ? row.is_valid : null,
      },
    });
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_SNAPSHOT });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUN_OWNERS as TABLE_NAMES });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUNS as TABLE_NAMES });
    await this.#db.clearTable({ tableName: TABLE_WORKFLOW_RUN_ENTRIES as TABLE_NAMES });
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

  #runsTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUNS, schemaName: getSchemaName(this.#schema) });
  }

  #entriesTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUN_ENTRIES, schemaName: getSchemaName(this.#schema) });
  }

  /**
   * A jsonb array of {@link EntryRow} for the storage v2 run `alias` refers to, in `seq` order: each
   * step's latest entry (with the step's first-write position as `first_seq`, also from entries
   * written before `first_seq` existed), the step patches after it (for `latestStepResults`), and
   * the entries `materializeState` uses for the latest state: the latest full state or state base
   * and every state patch after it. Drafts are left out.
   *
   * With `summaryFieldsParam` (the parameter holding `STEP_RESULT_SUMMARY_FIELDS`), successful
   * steps other than `input` come back as their summary, built here so their data is never sent,
   * unless step patches follow it (the caller summarizes the patched result instead).
   * Like `summarizeStepResult`, it keeps a field that is JSON null and leaves out one that is absent.
   */
  #entriesSql(alias: string, { summaryFieldsParam }: { summaryFieldsParam?: string } = {}): string {
    let payload = 'x.payload';
    if (summaryFieldsParam) {
      const summarized = `(x.kind = 'step' AND x.step_id <> 'input' AND x.payload ->> 'status' = 'success'
        AND (x.patch_seq IS NULL OR x.patch_seq < x.seq))`;
      payload = `CASE WHEN ${summarized} THEN (
          SELECT COALESCE(jsonb_object_agg(f.key, f.value), '{}'::jsonb)
          FROM jsonb_each(x.payload) f WHERE f.key = ANY(${summaryFieldsParam}::text[])
        ) ELSE x.payload END, 'summarized', ${summarized}`;
    }
    return `(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'seq', x.seq, 'first_seq', x.first_seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL,
          'payload', ${payload}
        ) ORDER BY x.seq), '[]'::jsonb)
      FROM (
        SELECT e.seq, e.kind, e.step_id, e.payload,
          ROW_NUMBER() OVER (PARTITION BY e.kind, e.step_id ORDER BY e.seq DESC) AS rn,
          MIN(COALESCE(e.first_seq, e.seq)) OVER (PARTITION BY e.kind, e.step_id) AS first_seq,
          MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
          MAX(CASE WHEN e.kind = 'step-patch' THEN e.seq END) OVER (PARTITION BY e.step_id) AS patch_seq,
          MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
        FROM ${this.#entriesTable()} e
        WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id AND e.kind <> 'state-draft'
      ) x
      WHERE CASE x.kind
        WHEN 'step' THEN x.rn = 1
        WHEN 'step-patch' THEN x.seq > x.step_seq
        ELSE x.base_seq IS NULL OR x.seq >= x.base_seq
      END)`;
  }

  /**
   * A jsonb array of {@link EntryRow} with the entries of the steps `stepIdsParam` names in the run
   * `alias` refers to: each step's latest entry (up to `upToSeqParam`, when given) and the step
   * patches after it.
   */
  #stepEntriesSql(alias: string, stepIdsParam: string, upToSeqParam?: string): string {
    const upTo = upToSeqParam ? `AND (${upToSeqParam}::int IS NULL OR e.seq <= ${upToSeqParam}::int)` : '';
    return `(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'seq', x.seq, 'first_seq', x.first_seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL,
          'payload', x.payload
        ) ORDER BY x.seq), '[]'::jsonb)
      FROM (
        SELECT e.seq, e.kind, e.step_id, e.payload,
          MAX(CASE WHEN e.kind = 'step' THEN e.seq END) OVER (PARTITION BY e.step_id) AS step_seq,
          MIN(CASE WHEN e.kind = 'step' THEN COALESCE(e.first_seq, e.seq) END) OVER (PARTITION BY e.step_id) AS first_seq
        FROM ${this.#entriesTable()} e
        WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id
          AND e.kind IN ('step', 'step-patch') AND e.step_id = ANY(${stepIdsParam}::text[])
          ${upTo}
      ) x
      WHERE x.seq >= x.step_seq)`;
  }

  /**
   * A jsonb array of {@link EntryRow} with the entries `materializeState` uses for the state of the
   * storage v2 run `alias` refers to as of a version: `seqParam` its `seq` (latest when null),
   * `draftParam` whether it is a draft. For a draft, every state entry up to it, as the drafts it is
   * on can build on any earlier version; otherwise the latest full state or state base up to it and
   * the state patches after it.
   *
   * With `keysParam` (a text[] parameter, or null for every key), full states keep only those
   * top-level keys and patches only the ops on them or on the root, so other keys are never sent.
   * The result still needs `pickStateKeys`: root ops and drafts aren't filtered.
   */
  #stateEntriesSql(alias: string, seqParam: string, draftParam: string, keysParam: string): string {
    const payload = `CASE
        WHEN ${keysParam}::text[] IS NULL THEN x.payload
        WHEN x.kind = 'state' AND jsonb_typeof(x.payload) = 'object' THEN (
          SELECT COALESCE(jsonb_object_agg(f.key, f.value), '{}'::jsonb)
          FROM jsonb_each(x.payload) f WHERE f.key = ANY(${keysParam}::text[])
        )
        WHEN x.kind = 'state-patch' AND jsonb_typeof(x.payload) = 'array' THEN (
          SELECT COALESCE(jsonb_agg(o.op ORDER BY o.ord), '[]'::jsonb)
          FROM jsonb_array_elements(x.payload) WITH ORDINALITY AS o(op, ord)
          WHERE COALESCE(jsonb_array_length(o.op -> 'path'), 0) = 0 OR o.op -> 'path' ->> 0 = ANY(${keysParam}::text[])
        )
        ELSE x.payload END`;
    return `(SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'seq', x.seq, 'kind', x.kind, 'step_id', x.step_id, 'absent', x.payload IS NULL, 'payload', ${payload}
        ) ORDER BY x.seq), '[]'::jsonb)
      FROM (
        SELECT e.seq, e.kind, e.step_id, e.payload,
          MAX(CASE WHEN e.kind IN ('state', 'state-base') THEN e.seq END) OVER () AS base_seq
        FROM ${this.#entriesTable()} e
        WHERE e.workflow_name = ${alias}.workflow_name AND e.run_id = ${alias}.run_id
          AND e.kind NOT IN ('step', 'step-patch') AND (${seqParam}::int IS NULL OR e.seq <= ${seqParam}::int)
      ) x
      WHERE ${draftParam}::boolean OR (x.kind <> 'state-draft' AND (x.base_seq IS NULL OR x.seq >= x.base_seq)))`;
  }

  /**
   * Selects v1 snapshot rows and storage v2 runs as one result, newest first. Each version
   * has its own WHERE clause; `null` leaves it out. Storage v2 rows carry their header and
   * entries, or in summary mode only the summary snapshot. `page` is appended to the
   * combined, ordered rows (e.g. `LIMIT 1`).
   */
  async #runsQuery({
    v1Where,
    v2Where,
    v1Snapshot = 'snapshot',
    summary,
    page = '',
  }: {
    v1Where: string | null;
    v2Where: string | null;
    v1Snapshot?: string;
    summary?: boolean;
    page?: string;
  }): Promise<string> {
    const branches: string[] = [];
    if (v1Where !== null) {
      // Legacy snapshot tables may lack these columns; v1 reads used to select `*`.
      const optional = { resourceId: 'text', createdAtZ: 'timestamptz', updatedAtZ: 'timestamptz' };
      const columns: Record<string, string> = {};
      for (const [column, type] of Object.entries(optional)) {
        const exists = (await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, column)) !== null;
        columns[column] = exists ? `"${column}"` : `NULL::${type} AS "${column}"`;
      }
      branches.push(
        `SELECT workflow_name, run_id, ${columns.resourceId}, ${v1Snapshot} AS snapshot, NULL::jsonb AS header,
           "createdAt", ${columns.createdAtZ}, "updatedAt", ${columns.updatedAtZ}, 1 AS version
         FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} ${v1Where}`,
      );
    }
    if (v2Where !== null) {
      const columns = summary
        ? `${summarySnapshotSql('header')} AS snapshot, NULL::jsonb AS header`
        : `NULL AS snapshot, ${storedHeaderSql('runs')} AS header`;
      branches.push(
        `SELECT workflow_name, run_id, "resourceId", ${columns},
           "createdAt", "createdAtZ", "updatedAt", "updatedAtZ", 2 AS version
         FROM ${this.#runsTable()} runs ${v2Where}`,
      );
    }
    const entries = summary ? '' : `, CASE WHEN p.version = 2 THEN ${this.#entriesSql('p')} END AS entries`;
    return `SELECT p.*${entries}
      FROM (${branches.join(' UNION ALL ')} ORDER BY "createdAt" DESC ${page}) p
      ORDER BY p."createdAt" DESC`;
  }

  /**
   * The `base` that `materializeState` takes for a run's entries (as of `at`, or latest): the state
   * version of another run it builds on (`stateBaseOf`), resolved recursively, else undefined. `{}`
   * when that run isn't stored. One query per run in the chain. With `keys`, the base may hold only
   * those keys (see `#stateAt`).
   */
  async #stateBase(
    q: Queryable,
    entries: readonly WorkflowRunEntry[],
    at?: StateVersion,
    keys?: readonly string[],
  ): Promise<Record<string, any> | undefined> {
    const ref = stateBaseOf(entries, at);
    if (!ref) return undefined;
    return (await this.#stateAt(q, ref.workflowName, ref.runId, ref, keys)) ?? {};
  }

  /**
   * A storage v2 run's state as of the version `at` (latest without it), or null when the run isn't
   * stored. With `keys`, only reads the entries' parts for those keys: the result holds them, and
   * maybe others a root op or draft set, so pick them from it.
   */
  async #stateAt(
    q: Queryable,
    workflowName: string,
    runId: string,
    at?: StateVersion,
    keys?: readonly string[],
  ): Promise<Record<string, any> | null> {
    const row = await q.oneOrNone<{ entries: EntryRow[] }>(
      `SELECT ${this.#stateEntriesSql('r', '$3', '$4', '$5')} AS entries
       FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
      [workflowName, runId, at?.seq ?? null, at?.draft === true, keys ?? null],
    );
    if (!row) return null;
    const entries = toEntries(row.entries);
    return materializeState(entries, { at, base: await this.#stateBase(q, entries, at, keys) });
  }

  /**
   * Before a run is deleted, stores the full state in place of every `state-base` entry built on
   * it, so the runs built on it keep reading the same state. Runs inside the delete's transaction.
   */
  async #detachStateChildren(q: Queryable, workflowName: string, runId: string): Promise<void> {
    const children = await q.manyOrNone<{ workflow_name: string; run_id: string; seq: number; payload: StateRef }>(
      `SELECT workflow_name, run_id, seq, payload FROM ${this.#entriesTable()}
       WHERE kind = 'state-base' AND (${STATE_BASE_RUN_EXPR}) = ($1, $2)`,
      [workflowName, runId],
    );
    const states = new Map<string, Record<string, any>>();
    for (const child of children) {
      const version = `${child.payload.seq}:${child.payload.draft === true}`;
      let state = states.get(version);
      if (!state) {
        state = (await this.#stateAt(q, workflowName, runId, child.payload)) ?? {};
        states.set(version, state);
      }
      await q.none(
        `UPDATE ${this.#entriesTable()} SET kind = 'state', payload = $4::jsonb
         WHERE workflow_name = $1 AND run_id = $2 AND seq = $3`,
        [child.workflow_name, child.run_id, child.seq, toRunJson(state)],
      );
    }
  }

  /** Rebuilds a storage v2 run's `WorkflowRunState` from its header and `#entriesSql` rows. */
  async #materializeRun(client: Queryable, header: WorkflowRunHeader, rows: EntryRow[]): Promise<WorkflowRunState> {
    const entries = toEntries(rows);
    return materializeWorkflowRun(header, entries, await this.#stateBase(client, entries));
  }

  /** Parses a row of `#runsQuery`. */
  async #parseRun(client: Queryable, row: Record<string, any>): Promise<WorkflowRun> {
    if (row.version !== 2) {
      const run = this.parseWorkflowRun(row);
      return { ...run, snapshot: restoreToolArgsOrder(run.snapshot) };
    }
    // `toEntries` already restored the entries. A second pass would take the run's own data for a saved order.
    const snapshot = row.entries ? await this.#materializeRun(client, row.header, row.entries) : row.snapshot;
    return { ...this.parseWorkflowRun({ ...row, snapshot }), storageVersion: 2 };
  }

  #runError(operation: string, workflowName: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('PG', operation, 'FAILED'),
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
      const row = await this.#db.client.oneOrNone<StoredWorkflowRunHeader & { resourceId: string | null }>(
        `SELECT ${HEADER_COLUMNS}, "resourceId" FROM ${this.#runsTable()} r WHERE workflow_name = $1 AND run_id = $2`,
        [workflowName, runId],
      );
      if (!row) return null;
      const { resourceId, ...header } = row;
      return resourceId === null ? header : { ...header, resourceId };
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
      const run = await this.#db.client.oneOrNone<StoredWorkflowRunHeader & { entries: EntryRow[] }>(
        `SELECT ${HEADER_COLUMNS}, ${this.#entriesSql('r', { summaryFieldsParam: summary ? '$3' : undefined })} AS entries
         FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
        summary ? [workflowName, runId, STEP_RESULT_SUMMARY_FIELDS] : [workflowName, runId],
      );
      if (!run) return null;

      const { entries: rows, ...header } = run;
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
      const base = await this.#stateBase(this.#db.client, entries);
      return {
        ...header,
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
      // each step's latest entry (up to `upToSeq`) and the step patches after it.
      const run = await this.#db.client.oneOrNone<{ lastSeq: number; runToken: string; entries: EntryRow[] }>(
        `SELECT r."lastSeq", r."runToken", ${this.#stepEntriesSql('r', '$3', '$4')} AS entries
         FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
        [workflowName, runId, stepIds, upToSeq ?? null],
      );
      if (!run) return null;
      if (expectedLastSeq !== undefined && run.lastSeq !== expectedLastSeq) return null;
      if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return null;
      return Object.fromEntries(latestStepResults(toEntries(run.entries))) as Record<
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
      const row = await this.#db.client.oneOrNone<
        StoredWorkflowRunHeader & { resourceId: string | null; entries: EntryRow[] }
      >(
        `SELECT ${HEADER_COLUMNS}, "resourceId", ${this.#stepEntriesSql('r', '$3')} AS entries
         FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
        [workflowName, runId, [stepId]],
      );
      if (!row) return null;
      const { resourceId, entries, ...header } = row;
      const steps = Object.fromEntries(latestStepResults(toEntries(entries))) as Record<
        string,
        StepResult<any, any, any, any>
      >;
      return { ...header, ...(resourceId !== null && { resourceId }), steps };
    } catch (error) {
      throw this.#runError('LOAD_WORKFLOW_RUN_STEP', workflowName, runId, error);
    }
  }

  async updateWorkflowRunHeader({
    workflowName,
    runId,
    opts,
    fence: explicitFence,
  }: {
    workflowName: string;
    runId: string;
    opts: UpdateWorkflowStateOptions;
    fence?: RunFence;
  }): Promise<StoredWorkflowRunHeader | undefined> {
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      // Before BEGIN is confirmed: the fence check (FOR SHARE) and the run lock (FOR UPDATE); neither writes.
      return await this.#db.client.tx(async t => {
        const [run] = await runFencedFlight(
          t,
          this.#runOwnersTable(),
          fence,
          'updateWorkflowRunHeader',
          () =>
            [
              t.oneOrNone<{ header: WorkflowRunHeader }>(
                `SELECT header FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
                [workflowName, runId],
              ),
            ] as const,
        );
        if (!run) return undefined;
        const { expectedStatus, ...patch } = opts;
        if (!matchesExpectedWorkflowStatus(run.header.status, expectedStatus)) return undefined;
        const header = { ...run.header, ...patch };
        const now = new Date();
        const values = [workflowName, runId, toPgJson(header), header.status, now, now];
        // `one` can't reject here: the locked row is still there, so the update returns it.
        const [updated] = await runFlight(
          t,
          () =>
            [
              t.one<StoredWorkflowRunHeader>(
                `UPDATE ${this.#runsTable()} r
                 SET header = $3::jsonb, status = $4, "updatedAt" = $5, "updatedAtZ" = $6
                 WHERE workflow_name = $1 AND run_id = $2
                 RETURNING ${HEADER_COLUMNS}`,
                values,
              ),
            ] as const,
          { commit: true },
        );
        return updated;
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('UPDATE_WORKFLOW_RUN_HEADER', workflowName, runId, error);
    }
  }

  /**
   * Upserts a storage v2 run's header from `$1`–`$17` ({@link #headerParams}), adds `$7` (the
   * number of entries the write adds) to `lastSeq`, applies the write to the state columns, and
   * returns the new `lastSeq`, `stateShared` and `runToken`. `$16` is the run token of a run the
   * write creates; a stored run keeps its own. `$17` is the step graph (see {@link storedHeader}).
   * A checkpoint's state entries come last, so its `startStateSeq` is the new `lastSeq`; an append
   * keeps the stored one unless given `$18`. The header's row lock is held until commit, so the
   * writes to one run commit in `seq` order. With `expectedParam` (a text array of statuses), a
   * stored run whose status isn't in it is left as is and nothing is returned. With `fenced`,
   * nothing is written unless the statement's `claim` CTE ({@link runFenceCte}) has a row. With
   * `requireStored`, nothing is written unless the run is stored: its row is locked against a
   * delete for the statement, and a run deleted first isn't created again. With `runTokenParam`, a
   * stored run with another `runToken` (its id reused after a delete) is left as is.
   */
  #upsertHeaderSql(
    checkpoint: boolean,
    expectedParam?: string,
    fenced?: boolean,
    lastTriggerParam?: string,
    requireStored?: boolean,
    runTokenParam?: string,
  ): string {
    const startStateSeq = checkpoint
      ? { insert: '$7::int', update: 'r."lastSeq" + EXCLUDED."lastSeq"' }
      : { insert: 'COALESCE($18::int, 0)', update: 'COALESCE($18::int, r."startStateSeq")' };
    const row = `$1, $2, $3, $4, $5, $6::jsonb, $17::jsonb, $7::int, ${startStateSeq.insert}, false,
          ${stateColumnsValues('$7::int', UPSERT_STATE_PARAMS)}, $16, $8, $9, $10, $11`;
    // An unchanged graph keeps the stored value: returning `r.step_graph` hands Postgres the same
    // TOAST pointer, so the value isn't stored again, where assigning the equal parameter would
    // rewrite it on every write. A header without a graph keeps the stored one.
    const guards = [
      ...(expectedParam ? [`r.status = ANY(${expectedParam}::text[])`] : []),
      ...(lastTriggerParam
        ? [`(r.header -> 'appliedTriggerEventIds' ->> -1) IS NOT DISTINCT FROM ${lastTriggerParam}::text`]
        : []),
      ...(runTokenParam ? [`r."runToken" = ${runTokenParam}::text`] : []),
    ];
    return `INSERT INTO ${this.#runsTable()} AS r
         (workflow_name, run_id, "resourceId", "threadId", status, header, step_graph, "lastSeq", "startStateSeq",
          "stateShared", ${STATE_COLUMNS}, "runToken", "createdAt", "updatedAt", "createdAtZ", "updatedAtZ")
       ${
         fenced || requireStored
           ? `SELECT ${row} WHERE ${[
               ...(fenced ? ['EXISTS (SELECT 1 FROM claim)'] : []),
               ...(requireStored
                 ? [
                     `EXISTS (SELECT 1 FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR KEY SHARE)`,
                   ]
                 : []),
             ].join(' AND ')}`
           : `VALUES (${row})`
       }
       ON CONFLICT (workflow_name, run_id) DO UPDATE
       SET "resourceId" = COALESCE(EXCLUDED."resourceId", r."resourceId"), "threadId" = EXCLUDED."threadId",
           status = EXCLUDED.status, header = EXCLUDED.header,
           step_graph = CASE WHEN EXCLUDED.step_graph IS NULL OR r.step_graph IS NOT DISTINCT FROM EXCLUDED.step_graph
             THEN r.step_graph ELSE EXCLUDED.step_graph END,
           "lastSeq" = r."lastSeq" + EXCLUDED."lastSeq",
           "startStateSeq" = ${startStateSeq.update},
           ${stateColumnsSet('r."lastSeq" + EXCLUDED."lastSeq"', UPSERT_STATE_PARAMS)},
           "updatedAt" = EXCLUDED."updatedAt", "updatedAtZ" = EXCLUDED."updatedAtZ"
       ${guards.length ? `WHERE ${guards.join(' AND ')}` : ''}
       RETURNING "lastSeq", "stateShared", "runToken"`;
  }

  #headerParams(run: RunWrite, entryCount: number, write: StateColumnsWrite | undefined): unknown[] {
    const now = new Date();
    const { header, stepGraph } = storedHeader(run.header);
    return [
      run.workflowName,
      run.runId,
      run.resourceId,
      run.threadId ?? null,
      run.header.status,
      header,
      entryCount,
      now,
      now,
      now,
      now,
      ...stateColumnsParams(write),
      crypto.randomUUID(),
      stepGraph,
    ];
  }

  async writeWorkflowRunCheckpoint({
    fence: explicitFence,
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
    const fence = resolveRunFence(this, explicitFence, run.runId);
    const expected = expectedStatus === undefined ? [] : [[expectedStatus].flat()];
    const lastTrigger = expectedLastTriggerEventId === undefined ? [] : [expectedLastTriggerEventId];
    const expectedToken = expectedRunToken === undefined ? [] : [expectedRunToken];
    try {
      // Flights: the fence check, the base lock and the upsert; with a state base, the base update and
      // its check; then the entries with COMMIT. The upsert goes out before the fence check's result
      // is known: when the check rejects, the transaction rolls back and no one saw the row.
      // Not readOnlyUntilBegin: the first flight's upsert writes, so it must wait for BEGIN's reply.
      return await this.#db.client.tx(async t => {
        const base = state === undefined ? stateBase : undefined;
        // Serialized as after the fence check, which still decides first when this throws.
        const headerValues = await serializeFenced(
          t,
          this.#runOwnersTable(),
          fence,
          'writeWorkflowRunCheckpoint',
          () => [
            ...this.#headerParams(run, entries.length, stateColumnsWrite({ state, stateBase, statePatch }, true)),
            ...expected,
            ...lastTrigger,
            ...expectedToken,
          ],
        );
        const [baseRow, header] = await runFencedFlight(
          t,
          this.#runOwnersTable(),
          fence,
          'writeWorkflowRunCheckpoint',
          () =>
            [
              // Before this run's own rows, so a delete of the base run (which locks its header, then
              // rewrites this run's entries) waits on this run rather than the other way round, and a
              // prune skips it. KEY SHARE, so the base run's own writes and its other children don't wait.
              // Its `lastSeq` as stored before this write bounds the version below: a run can only build
              // on state that already exists, so state bases can't form a loop.
              base
                ? t.oneOrNone<{ lastSeq: number }>(
                    `SELECT "lastSeq" FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR KEY SHARE`,
                    [base.workflowName, base.runId],
                  )
                : Promise.resolve(null),
              t.oneOrNone<{ lastSeq: number; stateShared: boolean; runToken: string }>(
                this.#upsertHeaderSql(
                  true,
                  expected.length ? '$18' : undefined,
                  false,
                  lastTrigger.length ? `$${18 + expected.length}` : undefined,
                  requireStoredRun,
                  expectedToken.length ? `$${18 + expected.length + lastTrigger.length}` : undefined,
                ),
                headerValues,
              ),
            ] as const,
        );
        // A guard rejected the write: the header is left as is, and so are the entries.
        if (!header) return null;
        if (base) {
          const baseLastSeq = baseRow?.lastSeq;
          // Shared before the version is checked: a checkpoint of the base run that committed first
          // dropped it, which the check sees; one that commits later sees the flag and keeps it.
          const [, { stored }] = await runFlight(
            t,
            () =>
              [
                t.none(
                  `UPDATE ${this.#runsTable()} SET "stateShared" = true
                   WHERE workflow_name = $1 AND run_id = $2 AND NOT "stateShared"`,
                  [base.workflowName, base.runId],
                ),
                t.one<{ stored: boolean }>(
                  `SELECT EXISTS (
                     SELECT 1 FROM ${this.#entriesTable()} WHERE workflow_name = $1 AND run_id = $2
                       AND CASE WHEN $4::boolean THEN kind = 'state-draft' AND seq = $3::int
                           ELSE kind IN ('state', 'state-base') AND seq <= $3::int END
                   ) AS stored`,
                  [base.workflowName, base.runId, base.seq, base.draft === true],
                ),
              ] as const,
          );
          if (!stored || baseLastSeq === undefined || base.seq > baseLastSeq) {
            throw new Error(
              `Workflow run ${run.workflowName}/${run.runId} builds on state version ${base.seq} of ${base.workflowName}/${base.runId}, which is not stored`,
            );
          }
        }
        const { lastSeq, stateShared, runToken } = header;
        const entryValues = [run.workflowName, run.runId, lastSeq, entries.length, toRunJson(entries)];
        // A new statement under READ COMMITTED: with the header locked above, it sees every
        // append that committed before this checkpoint, so none of their entries survive it.
        // The state entries do when another run's state builds on this one's, which can name
        // an earlier version.
        await runFlight(
          t,
          () =>
            [
              t.none(
                `DELETE FROM ${this.#entriesTable()}
                 WHERE workflow_name = $1 AND run_id = $2${stateShared ? ` AND kind IN ('step', 'step-patch')` : ''}`,
                [run.workflowName, run.runId],
              ),
              t.none(
                `INSERT INTO ${this.#entriesTable()} (workflow_name, run_id, seq, kind, step_id, payload)
                 SELECT $1, $2, $3::int - $4::int + e.ord, ${ENTRY_VALUES}
                 FROM ${entryRows('$5')}`,
                entryValues,
              ),
            ] as const,
          { commit: true },
        );
        return { lastSeq, runToken };
      });
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('WRITE_WORKFLOW_RUN_CHECKPOINT', run.workflowName, run.runId, error);
    }
  }

  /**
   * One statement: the header upsert (header-less, `#appendWithoutHeader`'s update) numbers the
   * entries inserted after it. With step guards or a header patch, `#appendLocked` in a transaction.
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
    const expected = expectedStatus === undefined ? undefined : [expectedStatus].flat();
    const fence = resolveRunFence(this, args.fence, runId);
    const guarded = !!(args.startGuard || args.completionGuard);
    if (guarded && args.header) throw new Error('Step guards apply to header-less appends');
    if (args.headerPatch && args.header) throw new Error('A header patch applies to header-less appends');
    let row: LockedAppendRow | null;
    try {
      if (args.header) {
        const run: RunWrite = {
          workflowName,
          runId,
          resourceId: args.resourceId,
          threadId: args.threadId,
          header: args.header,
        };
        const values = await serializeFenced(
          this.#db.client,
          this.#runOwnersTable(),
          fence,
          'appendWorkflowRunEntries',
          () => [
            ...this.#headerParams(run, entries.length, write),
            startStateSeq ?? null,
            toRunJson(entries),
            ...(expected ? [expected] : []),
          ],
        );
        // When `expectedStatus` or the fence rejects the write, `h` has no row, so neither has the insert.
        const ctes = `h AS (${this.#upsertHeaderSql(false, expected ? '$20' : undefined, !!fence)}),
             ${appendEntriesSql(this.#entriesTable(), '$7', '$19')}`;
        if (!fence) {
          return await this.#db.client.oneOrNone<{ lastSeq: number; runToken: string }>(
            `WITH ${ctes}
             SELECT "lastSeq", "runToken" FROM h`,
            values,
          );
        }
        return await runFencedStatement<{ lastSeq: number; runToken: string }>(
          this.#db.client,
          fence,
          'appendWorkflowRunEntries',
          `WITH ${runFenceCte(this.#runOwnersTable(), values.length + 1)}, ${ctes}
           ${fencedResultSql('h', 'h."lastSeq", h."runToken"')}`,
          [...values, ...runFenceParams(fence)],
        );
      }
      // A locked append sends before BEGIN is confirmed only the fence check (FOR SHARE), the run lock
      // (FOR UPDATE) and the guard read (SELECT); none writes.
      row =
        guarded || args.headerPatch
          ? await this.#db.client.tx(t => this.#appendLocked(t, { ...args, expected, fence }), READ_ONLY_UNTIL_BEGIN)
          : await this.#appendWithoutHeader(this.#db.client, {
              workflowName,
              runId,
              entries,
              write,
              requestContext: args.requestContext,
              startStateSeq,
              expected,
              fence,
            });
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
    if (!row) return null;
    const { lastSeq, runToken, header, headerApplied, ...columns } = row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, runToken, ...(args.headerPatch && { headerApplied: !!headerApplied, header }) };
  }

  /**
   * `#appendLocked` in a transaction, with the marked step's entry copied from its stored one by
   * the append statement, so its result is never read here.
   */
  async appendWorkflowRunEntriesContinuing(
    args: ContinuingAppendArgs,
  ): Promise<{ lastSeq: number; runToken: string; headerApplied?: boolean; header?: WorkflowRunHeader } | null> {
    const { workflowName, runId } = args;
    const fence = resolveRunFence(this, args.fence, runId);
    let row: LockedAppendRow | null;
    try {
      // Before BEGIN is confirmed, as the locked append in `appendWorkflowRunEntries`: the fence check,
      // the run lock and the guard read; none writes.
      row = await this.#db.client.tx(t => this.#appendLocked(t, { ...args, fence }), READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_ENTRIES', workflowName, runId, error);
    }
    if (!row) return null;
    const { lastSeq, runToken, header, headerApplied, ...columns } = row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, runToken, ...(args.headerPatch && { headerApplied: !!headerApplied, header }) };
  }

  /**
   * A header-less append under the run's row lock, held from the read through the append, so no
   * other write lands between them. With step guards, of one step checked by them against the run
   * as stored, as `updateWorkflowResults` checks a v1 snapshot. With `headerPatch`, the append's
   * own statement also applies the patch when the locked header's status matches its
   * `expectedStatus`, and returns the header as stored after the write.
   *
   * Two flights: the fence check, the lock and the guard read, then the append with `COMMIT`. The
   * server runs a flight's statements in order, so the guard read takes its snapshot after the lock
   * was granted, as when it waited for the lock's reply. When the statements don't travel together,
   * the guard read is sent after the status check and only for a stored run, as without flights.
   */
  async #appendLocked(
    t: Queryable,
    {
      workflowName,
      runId,
      steps,
      stepPatches,
      state,
      statePatch,
      requestContext,
      startStateSeq,
      expected,
      startGuard,
      completionGuard,
      headerPatch,
      continued,
      fence,
    }: {
      workflowName: string;
      runId: string;
      steps: Record<string, StepResult<any, any, any, any>>;
      stepPatches?: Record<string, StatePatchOp[]>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      requestContext?: Record<string, any>;
      startStateSeq?: number;
      expected?: WorkflowRunStatus[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
      headerPatch?: UpdateWorkflowStateOptions;
      continued?: { stepId: string; eventId?: string };
      fence?: RunFence;
    },
  ): Promise<LockedAppendRow | null> {
    const guarded = !!(startGuard || completionGuard);
    // A prune by name writes no step of its own: it guards the step it marks.
    const pruneByName = !!(completionGuard?.pruneOnly && continued);
    const [stepId, ...others] = pruneByName ? [continued!.stepId] : Object.keys(steps);
    const guardReadArgs = {
      workflowName,
      runId,
      stepIds: pruneByName ? [] : [stepId!, ...(startGuard?.previousStep ? [startGuard.previousStep.stepId] : [])],
      continuedStepId: (startGuard || pruneByName) && continued ? continued.stepId : undefined,
    };
    // Sent with the lock only when the two travel together; otherwise after it, only when needed.
    const readWithLock = guarded && sendsFlightsTogether(t);
    const [run, sentRead] = await runFencedFlight(
      t,
      this.#runOwnersTable(),
      fence,
      // Only `appendWorkflowRunEntriesContinuing` passes `continued`.
      continued ? 'appendWorkflowRunEntriesContinuing' : 'appendWorkflowRunEntries',
      () =>
        [
          t.oneOrNone<{ header: WorkflowRunHeader }>(
            `SELECT header FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
            [workflowName, runId],
          ),
          readWithLock ? this.#readGuardedSteps(t, guardReadArgs) : Promise.resolve(null),
        ] as const,
    );
    // After the fence check, whose conflict comes first.
    if (guarded && (!stepId || others.length)) throw new Error('A guarded append writes exactly one step');
    if (run && !matchesExpectedWorkflowStatus(run.header.status, expected)) return null;
    let written = steps;
    let stateWrite: { state?: Record<string, any>; statePatch?: StatePatchOp[] } = { state, statePatch };
    let copied: string | undefined;
    if (guarded) {
      const guardRead = readWithLock || !run ? sentRead : await this.#readGuardedSteps(t, guardReadArgs);
      const guardedWrite = await this.#checkStepGuards(t, {
        workflowName,
        runId,
        run,
        guardRead,
        stepId: stepId!,
        steps,
        state,
        statePatch,
        startGuard,
        completionGuard,
        continued,
      });
      if (!guardedWrite) return null;
      ({ written, stateWrite, copied } = guardedWrite);
    } else if (!run) {
      return null;
    }
    // A prune only marks the step; like `updateWorkflowResults`, it leaves state and request context as stored.
    const mergedContext = completionGuard?.pruneOnly ? undefined : requestContext;
    // Checked against the header as locked: the append doesn't change the status. Patched after the
    // append's `requestContext` merge, as `updateWorkflowRunHeader` right after the append would.
    let patched: WorkflowRunHeader | undefined;
    if (headerPatch) {
      const { expectedStatus, ...patch } = headerPatch;
      if (matchesExpectedWorkflowStatus(run!.header.status, expectedStatus)) {
        const stored = run!.header;
        // Through JSON, as the SQL `||` merge sees it: a key set to `undefined` keeps the stored value.
        const merged =
          mergedContext === undefined
            ? stored
            : {
                ...stored,
                requestContext: { ...objectOrEmpty(stored.requestContext), ...JSON.parse(toPgJson(mergedContext)) },
              };
        patched = { ...merged, ...patch };
      }
    }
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
    const append = this.#appendStatement({
      workflowName,
      runId,
      entries,
      write: stateColumnsWrite(stateWrite, false),
      // The patched header already carries the merged request context.
      requestContext: patched ? undefined : mergedContext,
      startStateSeq,
      patchedHeader: patched,
      returnHeader: !!headerPatch,
    });
    // Its only failure is a server error: under the lock it updates the run's one row.
    const [row] = await runFlight(t, () => [this.#sendAppend(t, append)] as const, { commit: true });
    return row && { ...row, headerApplied: !!patched };
  }

  /**
   * `assertWorkflowStepGuard` against the locked run, and what the guarded append writes: the step
   * (marked `__continuationStarted` by a prune), its predecessor when `startGuard.previousStep` still
   * names the occurrence it started, and the state unless it's a prune. Null when the run isn't
   * stored (the guard throws `missing` first). `guardRead` is `#readGuardedSteps`, sent after the
   * lock; it is ignored when the lock found no run.
   *
   * With `continued` (`appendWorkflowRunEntriesContinuing`), the step it names is written as its
   * stored result marked continued: under `startGuard` the predecessor, on the same condition as
   * `previousStep`; under a prune, the guarded step itself. That step is read as `status` and
   * `metadata` only, which is what the condition and the prune's guard look at, unless step
   * patches follow its latest entry or its payload isn't a JSON object: then its stored result is
   * read as the guard read on `main` gives it, decides, and is written marked. Otherwise it is
   * `copied`, which the append statement copies from the stored entry. A prune rejected as `stale`
   * reads the step in full, for the result the rejection reports.
   */
  async #checkStepGuards(
    t: Queryable,
    {
      workflowName,
      runId,
      run,
      guardRead,
      stepId,
      steps,
      state,
      statePatch,
      startGuard,
      completionGuard,
      continued,
    }: {
      workflowName: string;
      runId: string;
      run: { header: WorkflowRunHeader } | null;
      guardRead: GuardedRead | null;
      stepId: string;
      steps: Record<string, StepResult<any, any, any, any>>;
      state?: Record<string, any>;
      statePatch?: StatePatchOp[];
      startGuard?: WorkflowStepStartGuard;
      completionGuard?: WorkflowStepCompletionGuard;
      continued?: { stepId: string; eventId?: string };
    },
  ): Promise<{
    written: Record<string, StepResult<any, any, any, any>>;
    stateWrite: { state?: Record<string, any>; statePatch?: StatePatchOp[] };
    copied?: string;
  } | null> {
    const pruneOnly = completionGuard?.pruneOnly;
    // A prune by name guards the step it marks, so that step is the one read as `continued`.
    const pruneByName = !!(pruneOnly && continued);
    let snapshot: WorkflowRunState | null = null;
    // The stored step `continued` names: its `status` and `metadata` only, or its full result
    // (`continuedFull`) when step patches follow its latest entry, since a patch can change
    // either, or when its payload isn't an object, which the guard must see as it is.
    let continuedStored: StepResult<any, any, any, any> | undefined;
    let continuedFull = false;
    if (run) {
      // The run's lock is held, so `guardRead` saw every append committed before it, and found the
      // run: a locked row can't be deleted. The guard and the write below only read the guarded step
      // and its predecessor, so the snapshot holds just those, and the read under the lock doesn't
      // grow with the run.
      snapshot = materializeWorkflowRun(run.header, toEntries(guardRead?.entries ?? []));
      const read = guardRead?.continued;
      continuedFull = !!read && (read.patched || !read.object);
      if (continuedFull) {
        const full = await this.#readGuardedSteps(t, { workflowName, runId, stepIds: [continued!.stepId] });
        continuedStored = materializeWorkflowRun(run.header, toEntries(full?.entries ?? [])).context[continued!.stepId];
      } else if (read) {
        const { status, metadata } = read;
        continuedStored = { status, metadata } as StepResult<any, any, any, any>;
      }
      if (pruneByName && continuedStored !== undefined) setOwn(snapshot.context, stepId, continuedStored);
    }
    try {
      // Throws when the run isn't stored.
      assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });
    } catch (error) {
      if (!run || !isWorkflowStepConflictError(error)) throw error;
      if (pruneByName && error.reason === 'stale' && continuedStored && !continuedFull) {
        // The rejection reports the stored result, which the read above left out.
        const full = await this.#readGuardedSteps(t, { workflowName, runId, stepIds: [stepId] });
        const stored = materializeWorkflowRun(run.header, toEntries(full?.entries ?? [])).context[stepId];
        throw new WorkflowStepConflictError('stale', stored);
      }
      if (error.reason !== 'completed') throw error;
      // Recovering from a completed delivery takes the whole run as stored.
      // The graph is read here rather than in the lock read, which every guarded append takes.
      const { entries, stepGraph } = await t.one<{ entries: EntryRow[]; stepGraph: unknown }>(
        `SELECT ${this.#entriesSql('r')} AS entries, ${storedStepGraphSql('r')} AS "stepGraph"
         FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
        [workflowName, runId],
      );
      const stored = await this.#materializeRun(t, withStoredStepGraph(run.header, stepGraph), entries);
      throw new WorkflowStepConflictError('completed', error.storedResult, stored.requestContext, stored);
    }
    if (!snapshot) return null;
    // A core in the peer range older than its own-key lookup lets the guard pass an unstored step named
    // like an `Object.prototype` member as an unstamped row; there is then no stored result to mark.
    if (pruneByName && continuedStored === undefined) throw new WorkflowStepConflictError('stale');

    const written: Record<string, StepResult<any, any, any, any>> = {};
    // The step whose entry the append statement copies from its stored one.
    let copied: string | undefined;
    // Copying the `step` entry alone would drop the patches after it, so a result read in full is
    // written from here, as `main` wrote it.
    const markContinued = (id: string) => {
      if (continuedFull) setOwn(written, id, markedContinued(continuedStored!));
      else copied = id;
    };
    if (pruneByName) {
      markContinued(stepId);
    } else {
      const result = steps[stepId]!;
      setOwn(
        written,
        stepId,
        pruneOnly
          ? {
              ...result,
              metadata: { ...snapshot.context[stepId]?.metadata, ...result.metadata, __continuationStarted: true },
            }
          : result,
      );
    }
    const previous = startGuard?.previousStep;
    const previousResult = previous && snapshot.context[previous.stepId];
    if (previous && isRetiredBy(previousResult, stepId, previous)) {
      setOwn(written, previous.stepId, {
        ...previous.result,
        metadata: { ...previousResult!.metadata, ...previous.result.metadata, __continuationStarted: true },
      });
    }
    if (
      startGuard &&
      continued?.eventId !== undefined &&
      isRetiredBy(continuedStored, stepId, { stepId: continued.stepId, eventId: continued.eventId })
    ) {
      markContinued(continued.stepId);
    }
    return { written, stateWrite: pruneOnly ? {} : { state, statePatch }, copied };
  }

  /**
   * The guard read of `#checkStepGuards`, in one statement: the entries of `stepIds` (each one's
   * latest entry and the step patches after it). With `continuedStepId`, `continued` holds only
   * that step's latest entry's `status` and `metadata`, whether step patches follow it, and whether
   * its payload is a JSON object (null when it has no entry): what deciding whether to mark it, or
   * the guard of a prune by name, takes without its result. Null when the run isn't stored. Returns
   * the statement's own promise, so it can travel in a flight.
   */
  #readGuardedSteps(
    t: Queryable,
    {
      workflowName,
      runId,
      stepIds,
      continuedStepId,
    }: { workflowName: string; runId: string; stepIds: string[]; continuedStepId?: string },
  ): Promise<GuardedRead | null> {
    return t.oneOrNone<GuardedRead>(
      `SELECT ${this.#stepEntriesSql('r', '$3')} AS entries,
         (SELECT jsonb_build_object('status', o.payload -> 'status', 'metadata', o.payload -> 'metadata',
             'object', COALESCE(jsonb_typeof(o.payload) = 'object', false),
             'patched', EXISTS (
               SELECT 1 FROM ${this.#entriesTable()} p
               WHERE p.workflow_name = o.workflow_name AND p.run_id = o.run_id AND p.kind = 'step-patch'
                 AND p.step_id = o.step_id AND p.seq > o.seq
             ))
           FROM ${this.#entriesTable()} o
           WHERE o.workflow_name = r.workflow_name AND o.run_id = r.run_id AND o.kind = 'step' AND o.step_id = $4::text
           ORDER BY o.seq DESC LIMIT 1) AS continued
       FROM ${this.#runsTable()} r
       WHERE r.workflow_name = $1 AND r.run_id = $2`,
      [workflowName, runId, stepIds, continuedStepId ?? null],
    );
  }

  /** The step's latest entry and the step patches after it, for a merge into it. */
  #readStepEntries(
    t: Queryable,
    { workflowName, runId, stepId }: { workflowName: string; runId: string; stepId: string },
  ): Promise<EntryRow[]> {
    return t.any<EntryRow>(
      `SELECT seq, kind, step_id, payload IS NULL AS absent, payload FROM ${this.#entriesTable()}
       WHERE workflow_name = $1 AND run_id = $2 AND step_id = $3 AND kind IN ('step', 'step-patch')
         AND seq >= (SELECT seq FROM ${this.#entriesTable()}
           WHERE workflow_name = $1 AND run_id = $2 AND kind = 'step' AND step_id = $3
           ORDER BY seq DESC LIMIT 1)
       ORDER BY seq`,
      [workflowName, runId, stepId],
    );
  }

  /** Locks the run's v1 record with `sql`, for a delete that checks it; resolves null when there is no statement. */
  #lockSnapshot(
    t: Queryable,
    sql: string | undefined,
    { workflowName, runId }: { workflowName: string; runId: string },
  ): Promise<{ status: string | null; guardedOnlySnapshotId: string | null } | null> {
    if (!sql) return Promise.resolve(null);
    return t.oneOrNone<{ status: string | null; guardedOnlySnapshotId: string | null }>(sql, [runId, workflowName]);
  }

  /** The run's state entries, and the state references other runs hold to them, for dropping unused ones. */
  #readStateEntriesAndRefs(t: Queryable, { workflowName, runId }: { workflowName: string; runId: string }) {
    return [
      t.manyOrNone<{ seq: number; kind: WorkflowRunEntry['kind']; on: StateVersion | null }>(
        `SELECT seq, kind, payload -> 'on' AS on FROM ${this.#entriesTable()}
         WHERE workflow_name = $1 AND run_id = $2 AND kind NOT IN ('step', 'step-patch')`,
        [workflowName, runId],
      ),
      t.manyOrNone<{ payload: StateRef }>(
        `SELECT payload FROM ${this.#entriesTable()}
         WHERE kind = 'state-base' AND (${STATE_BASE_RUN_EXPR}) = ($1, $2)`,
        [workflowName, runId],
      ),
    ] as const;
  }

  /**
   * A header-less append (`WorkflowRunAppendHeader`) in one statement; see {@link #appendStatement}.
   * With `fence`, the fence check runs in the same statement.
   */
  async #appendWithoutHeader(
    q: Queryable,
    { fence, ...append }: AppendStatementArgs & { fence?: RunFence },
  ): Promise<LockedAppendRow | null> {
    const statement = await serializeFenced(q, this.#runOwnersTable(), fence, 'appendWorkflowRunEntries', () =>
      this.#appendStatement({ ...append, fenced: !!fence }),
    );
    if (!fence) return this.#sendAppend(q, statement);
    return runFencedStatement<AppendedRow>(
      q,
      fence,
      'appendWorkflowRunEntries',
      `WITH ${runFenceCte(this.#runOwnersTable(), statement.values.length + 1)}, ${statement.ctes}
       ${fencedResultSql('h')}`,
      [...statement.values, ...runFenceParams(fence)],
    );
  }

  /**
   * Sends an unfenced {@link #appendStatement}. Returns the statement's own promise, so a commit
   * flight can carry it.
   */
  #sendAppend(q: Queryable, { ctes, values }: AppendStatement): Promise<LockedAppendRow | null> {
    return q.oneOrNone<LockedAppendRow>(`WITH ${ctes} SELECT * FROM h`, values);
  }

  /**
   * The statement of a header-less append (`WorkflowRunAppendHeader`), as its CTEs and values: adds
   * the entries after the run's `lastSeq`, merges `requestContext` into the header's, and applies
   * `write` to the state columns. The row lock orders concurrent appends. No row when the run isn't
   * stored, or when its status isn't one of `expected`. With `fenced`, no row either unless a
   * `claim` CTE ({@link runFenceCte}) the caller adds has one. `patchedHeader` replaces the stored
   * header and its status; the caller holds the row lock it was computed under and merges
   * `requestContext` into it rather than passing it. With `returnHeader`, the row also carries the
   * header as stored after the write. Built, values serialized, before anything is sent, so a
   * flight can issue it at once; throws when a value can't be serialized.
   */
  #appendStatement({
    workflowName,
    runId,
    entries,
    write,
    requestContext,
    startStateSeq,
    expected,
    fenced,
    patchedHeader,
    returnHeader,
  }: AppendStatementArgs & { fenced?: boolean }): AppendStatement {
    const now = new Date();
    const values = [
      workflowName,
      runId,
      entries.length,
      requestContext === undefined ? null : toPgJson(requestContext),
      startStateSeq ?? null,
      ...stateColumnsParams(write),
      now,
      now,
      toRunJson(entries),
      expected ?? null,
      ...(patchedHeader ? [toPgJson(patchedHeader), patchedHeader.status] : []),
    ];
    const header = patchedHeader ? '$14::jsonb' : 'r.header';
    // `||` is a shallow merge, like spreading; a requestContext that isn't an object counts as `{}`.
    const ctes = `h AS (
         UPDATE ${this.#runsTable()} AS r
         SET "lastSeq" = r."lastSeq" + $3::int,
             header = CASE WHEN $4::jsonb IS NULL THEN ${header} ELSE jsonb_set(${header}, '{requestContext}',
               CASE WHEN jsonb_typeof(${header} -> 'requestContext') = 'object' THEN ${header} -> 'requestContext'
                 ELSE '{}'::jsonb END || $4::jsonb) END,${patchedHeader ? ' status = $15,' : ''}
             "startStateSeq" = COALESCE($5::int, r."startStateSeq"),
             ${stateColumnsSet('r."lastSeq" + $3::int', ['$6', '$7', '$8', '$9'])},
             "updatedAt" = $10, "updatedAtZ" = $11
         WHERE r.workflow_name = $1 AND r.run_id = $2 AND ($13::text[] IS NULL OR r.status = ANY($13::text[]))${fenced ? ' AND EXISTS (SELECT 1 FROM claim)' : ''}
         RETURNING "lastSeq", "runToken", ${STATE_COLUMNS}${returnHeader ? `, ${storedHeaderSql('r')} AS header` : ''}
       ),
       ${appendEntriesSql(this.#entriesTable(), '$3', '$12')}`;
    return { ctes, values };
  }

  async mergeWorkflowRunStepResult({
    workflowName,
    runId,
    stepId,
    result,
    requestContext,
    statePatch,
    fence: explicitFence,
  }: {
    workflowName: string;
    runId: string;
    stepId: string;
    result: StepResult<any, any, any, any>;
    requestContext?: Record<string, any>;
    statePatch?: StatePatchOp[];
    fence?: RunFence;
  }): Promise<{ lastSeq: number; result: StepResult<any, any, any, any> } | null> {
    const fence = resolveRunFence(this, explicitFence, runId);
    let written: { row: AppendedRow; result: StepResult<any, any, any, any> } | null;
    try {
      // Before BEGIN is confirmed: the fence check (FOR SHARE), the run lock (FOR UPDATE) and the step read (SELECT); none writes.
      written = await this.#db.client.tx(async t => {
        // Locks the run before reading the step, so a concurrent merge into it has committed first.
        // In one flight the read still runs after the lock was granted; when the two don't travel
        // together, the read is sent after the lock and only for a stored run, as without flights.
        const readWithLock = sendsFlightsTogether(t);
        const [run, sentRows] = await runFencedFlight(
          t,
          this.#runOwnersTable(),
          fence,
          'mergeWorkflowRunStepResult',
          () =>
            [
              t.oneOrNone(`SELECT 1 FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`, [
                workflowName,
                runId,
              ]),
              readWithLock ? this.#readStepEntries(t, { workflowName, runId, stepId }) : Promise.resolve([]),
            ] as const,
        );
        if (!run) return null;
        const rows = readWithLock ? sentRows : await this.#readStepEntries(t, { workflowName, runId, stepId });
        const latest = latestStepResults(toEntries(rows)).get(stepId) as StepResult<any, any, any, any> | undefined;
        const merged = mergeStepResult(latest, result);
        const append = this.#appendStatement({
          workflowName,
          runId,
          entries: journalEntries({ [stepId]: merged }, { statePatch }, false),
          write: stateColumnsWrite({ statePatch }, false),
          requestContext,
        });
        // Its only failure is a server error: under the lock it updates the run's one row.
        const [row] = await runFlight(t, () => [this.#sendAppend(t, append)] as const, { commit: true });
        return row && { row, result: merged };
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('MERGE_WORKFLOW_RUN_STEP_RESULT', workflowName, runId, error);
    }
    if (!written) return null;
    const { lastSeq, ...columns } = written.row;
    await this.checkpointStateIfDue({ workflowName, runId, columns });
    return { lastSeq, result: written.result };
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
    try {
      const state = await this.#stateAt(
        this.#db.client,
        workflowName,
        runId,
        seq === undefined ? undefined : { seq },
        keys,
      );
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
    await this.#db.client.none(
      `WITH h AS (
         UPDATE ${this.#runsTable()} AS r
         SET "lastSeq" = r."lastSeq" + 1, ${stateColumnsSet('r."lastSeq" + 1', ['$4', '$5', '$6', '$7'])}
         WHERE r.workflow_name = $1 AND r.run_id = $2 AND r."stateSeq" = $3::int
         RETURNING "lastSeq"
       )
       INSERT INTO ${this.#entriesTable()} (workflow_name, run_id, seq, kind, step_id, payload)
       SELECT $1, $2, h."lastSeq", 'state', NULL, $8::jsonb FROM h`,
      [workflowName, runId, stateSeq, ...stateColumnsParams(stateColumnsWrite({ state }, false)), toRunJson(state)],
    );
  }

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
    let row: { seq: number } | null;
    const fence = resolveRunFence(this, undefined, runId);
    const update = `h AS (
               UPDATE ${this.#runsTable()} SET "lastSeq" = "lastSeq" + 1, "stateShared" = true
               WHERE workflow_name = $1 AND run_id = $2${fence ? ' AND EXISTS (SELECT 1 FROM claim)' : ''}
               RETURNING "lastSeq"
             )`;
    const insert = `INSERT INTO ${this.#entriesTable()} (workflow_name, run_id, seq, kind, step_id, payload)
             SELECT $1, $2, h."lastSeq", 'state-draft', NULL, $3::jsonb FROM h
             RETURNING seq`;
    try {
      const values = await serializeFenced(
        this.#db.client,
        this.#runOwnersTable(),
        fence,
        'appendWorkflowRunStateDraft',
        () => [workflowName, runId, toRunJson(payload)],
      );
      row = fence
        ? await runFencedStatement<{ seq: number }>(
            this.#db.client,
            fence,
            'appendWorkflowRunStateDraft',
            `WITH ${runFenceCte(this.#runOwnersTable(), values.length + 1)}, ${update}, w AS (${insert})
             ${fencedResultSql('w')}`,
            [...values, ...runFenceParams(fence)],
          )
        : await this.#db.client.oneOrNone<{ seq: number }>(`WITH ${update} ${insert}`, values);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw this.#runError('APPEND_WORKFLOW_RUN_STATE_DRAFT', workflowName, runId, error);
    }
    if (!row) throw new Error(`Storage v2 run ${workflowName}/${runId} is not stored`);
    return row;
  }

  /**
   * Locks the run row, as every write does first, so a nested run's start (which takes the row
   * `FOR KEY SHARE` to check the version it builds on is stored) waits for the delete.
   */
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
      // Before BEGIN is confirmed: the run lock (FOR UPDATE) and the entries and refs reads (SELECT); none writes.
      await this.#db.client.tx(async t => {
        // In one flight the reads still run after the lock was granted. When the statements don't
        // travel together, the reads are sent after the checks and only when they pass, as without flights.
        const readWithLock = sendsFlightsTogether(t);
        const [run, ...sentReads] = await runFlight(
          t,
          () =>
            [
              t.oneOrNone<{ lastSeq: number; runToken: string; startStateSeq: number | null }>(
                `SELECT "lastSeq", "runToken", "startStateSeq" FROM ${this.#runsTable()}
                 WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
                [workflowName, runId],
              ),
              ...(readWithLock
                ? this.#readStateEntriesAndRefs(t, { workflowName, runId })
                : ([Promise.resolve([]), Promise.resolve([])] as const)),
            ] as const,
        );
        if (!run || run.lastSeq !== expectedLastSeq) return;
        if (expectedRunToken !== undefined && run.runToken !== expectedRunToken) return;
        const [entries, refs] = readWithLock
          ? sentReads
          : await runFlight(t, () => this.#readStateEntriesAndRefs(t, { workflowName, runId }));
        const unused = unusedStateEntries(
          entries.map(entry => ({ seq: entry.seq, kind: entry.kind, on: entry.on ?? undefined })),
          run.startStateSeq ?? undefined,
          [
            ...refs.map(ref => ref.payload),
            // A protected draft counts as referenced: its child's linking write may not have landed yet.
            ...(protectDraftSeqs ?? []).map(seq => ({ seq, draft: true as const })),
          ],
        );
        if (!unused.length) return;
        await runFlight(
          t,
          () =>
            [
              t.none(
                `DELETE FROM ${this.#entriesTable()} WHERE workflow_name = $1 AND run_id = $2 AND seq = ANY($3::int[])`,
                [workflowName, runId, unused],
              ),
            ] as const,
          { commit: true },
        );
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      this.logger.warn('Failed to drop unused storage v2 state entries', { workflowName, runId, error });
    }
  }

  // Ownership reads and writes always go to the primary client: a replica's
  // stale view of a lease would let a claim or a fenced write act on old data.

  supportsRunFencing(): boolean {
    return true;
  }

  #runOwnersTable(): string {
    return getTableName({ indexName: TABLE_WORKFLOW_RUN_OWNERS, schemaName: getSchemaName(this.#schema) });
  }

  async #readRunOwner(q: Queryable, runId: string): Promise<RunOwnershipRecord | null> {
    const row = await this.#readRunOwnerRow(q, runId);
    return row ? toRunOwnershipRecord(runId, row) : null;
  }

  /** The run's ownership row. Returns the statement's own promise, so a commit flight can carry it. */
  #readRunOwnerRow(q: Queryable, runId: string): Promise<RunOwnerRow | null> {
    return q.oneOrNone<RunOwnerRow>(`SELECT ${RUN_OWNER_COLUMNS} FROM ${this.#runOwnersTable()} WHERE "runId" = $1`, [
      runId,
    ]);
  }

  /**
   * Claims the run's locked ownership row, or returns null when the claim is refused. The lease
   * check runs in this statement, after the row lock is held, so it reads the database clock at the
   * moment the claim actually happens. Returns the statement's own promise, so a commit flight can
   * carry it.
   */
  #claimOwnerRow(
    q: Queryable,
    {
      runId,
      ownerId,
      leaseMs,
      expectedGeneration,
      force,
    }: Pick<ClaimRunOwnershipInput, 'runId' | 'ownerId' | 'leaseMs' | 'expectedGeneration' | 'force'>,
  ): Promise<RunOwnerRow | null> {
    return q.oneOrNone<RunOwnerRow>(
      `UPDATE ${this.#runOwnersTable()}
       SET generation = generation + 1, "ownerId" = $2, "leaseExpiresAt" = ${DB_NOW_MS} + $3,
           "updatedAt" = ${DB_NOW_MS}
       WHERE "runId" = $1
         AND ($4::bigint IS NULL OR generation = $4)
         AND ($5::boolean OR "leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= ${DB_NOW_MS})
       RETURNING ${RUN_OWNER_COLUMNS}`,
      [runId, ownerId, leaseMs, expectedGeneration ?? null, force === true],
    );
  }

  #ownershipError(operation: string, runId: string, error: unknown): MastraError {
    return new MastraError(
      {
        id: createStorageErrorId('PG', operation, 'FAILED'),
        domain: ErrorDomain.STORAGE,
        category: ErrorCategory.THIRD_PARTY,
        details: { runId },
      },
      error,
    );
  }

  async claimRunOwnership({
    runId,
    ownerId,
    leaseMs,
    force,
    expectedGeneration,
  }: ClaimRunOwnershipInput): Promise<ClaimRunOwnershipResult> {
    const table = this.#runOwnersTable();
    try {
      // Before BEGIN is confirmed: the ownership row lock (FOR UPDATE) alone; it writes nothing.
      return await this.#db.client.tx(async t => {
        const existing = await t.oneOrNone(`SELECT 1 FROM ${table} WHERE "runId" = $1 FOR UPDATE`, [runId]);
        if (!existing) {
          if (expectedGeneration !== undefined && expectedGeneration !== 0) {
            return { acquired: false, record: null };
          }
          // A first claim seeds its generation from the database clock, so a run
          // whose ownership row was pruned starts above every generation it had.
          const inserted = await t.oneOrNone<RunOwnerRow>(
            `INSERT INTO ${table} ("runId", generation, "ownerId", "leaseExpiresAt", "updatedAt")
             VALUES ($1, GREATEST(1, ${DB_NOW_MS}), $2, ${DB_NOW_MS} + $3, ${DB_NOW_MS})
             ON CONFLICT ("runId") DO NOTHING
             RETURNING ${RUN_OWNER_COLUMNS}`,
            [runId, ownerId, leaseMs],
          );
          if (inserted) return { acquired: true, record: toRunOwnershipRecord(runId, inserted) };
          // A concurrent first claim inserted the row; the update below claims against it.
        }
        const claim = { runId, ownerId, leaseMs, expectedGeneration, force };
        if (!sendsFlightsTogether(t)) {
          const claimed = await this.#claimOwnerRow(t, claim);
          if (claimed) return { acquired: true, record: toRunOwnershipRecord(runId, claimed) };
          return { acquired: false, record: await this.#readRunOwner(t, runId) };
        }
        // The owner read goes with the claim and COMMIT, so it costs no round trip. It sees what a
        // read after a refused claim sees; a claim that succeeded ignores it. Both return at most
        // one row, so only a server error rejects either.
        const [claimed, current] = await runFlight(
          t,
          () => [this.#claimOwnerRow(t, claim), this.#readRunOwnerRow(t, runId)] as const,
          { commit: true },
        );
        if (claimed) return { acquired: true, record: toRunOwnershipRecord(runId, claimed) };
        return { acquired: false, record: current && toRunOwnershipRecord(runId, current) };
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      throw this.#ownershipError('CLAIM_RUN_OWNERSHIP', runId, error);
    }
  }

  async renewRunOwnership({ leaseMs, ...fence }: RenewRunOwnershipInput): Promise<RenewRunOwnershipResult> {
    try {
      const renewed = await this.#db.client.oneOrNone<RunOwnerRow>(
        `UPDATE ${this.#runOwnersTable()}
         SET "leaseExpiresAt" = ${DB_NOW_MS} + $4, "updatedAt" = ${DB_NOW_MS}
         WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3 AND "leaseExpiresAt" IS NOT NULL
         RETURNING ${RUN_OWNER_COLUMNS}`,
        [fence.runId, fence.generation, fence.ownerId, leaseMs],
      );
      if (renewed) return { renewed: true, record: toRunOwnershipRecord(fence.runId, renewed) };
      return { renewed: false, record: await this.#readRunOwner(this.#db.client, fence.runId) };
    } catch (error) {
      throw this.#ownershipError('RENEW_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async releaseRunOwnership(fence: RunFence): Promise<boolean> {
    try {
      const released = await this.#db.client.oneOrNone(
        `UPDATE ${this.#runOwnersTable()}
         SET "leaseExpiresAt" = NULL, "updatedAt" = ${DB_NOW_MS}
         WHERE "runId" = $1 AND generation = $2 AND "ownerId" = $3
         RETURNING "runId"`,
        [fence.runId, fence.generation, fence.ownerId],
      );
      return released !== null;
    } catch (error) {
      throw this.#ownershipError('RELEASE_RUN_OWNERSHIP', fence.runId, error);
    }
  }

  async getRunOwnership({ runId }: { runId: string }): Promise<RunOwnershipRecord | null> {
    try {
      return await this.#readRunOwner(this.#db.client, runId);
    } catch (error) {
      throw this.#ownershipError('GET_RUN_OWNERSHIP', runId, error);
    }
  }

  /** Reads every run's record in one query. */
  async getRunOwnerships({ runIds }: { runIds: string[] }): Promise<Map<string, RunOwnershipRecord>> {
    const records = new Map<string, RunOwnershipRecord>();
    const ids = [...new Set(runIds)];
    if (ids.length === 0) {
      return records;
    }

    // One array parameter, so the query has no bound-parameter limit to chunk under.
    try {
      const rows = await this.#db.client.manyOrNone<RunOwnerRow & { runId: string }>(
        `SELECT "runId", ${RUN_OWNER_COLUMNS} FROM ${this.#runOwnersTable()} WHERE "runId" = ANY($1::text[])`,
        [ids],
      );
      for (const row of rows) {
        records.set(row.runId, toRunOwnershipRecord(row.runId, row));
      }

      return records;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_RUN_OWNERSHIPS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { runCount: ids.length },
        },
        error,
      );
    }
  }

  supportsWorkflowStepGuards(): boolean {
    return true;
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
    const fence = resolveRunFence(this, explicitFence, runId);
    try {
      // Use a transaction with row-level locking to ensure atomicity
      return await this.#db.client.tx(async t => {
        if (fence) await assertRunFence(t, this.#runOwnersTable(), fence, 'updateWorkflowResults');
        const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) });

        // Load existing snapshot within transaction with FOR UPDATE to lock the row
        // This prevents concurrent updates from reading stale data
        const existingSnapshotResult = await t.oneOrNone<{ snapshot: WorkflowRunState }>(
          `SELECT snapshot FROM ${tableName} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
          [workflowName, runId],
        );

        if (!existingSnapshotResult) {
          const v2 = await t.oneOrNone(`SELECT 1 FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2`, [
            workflowName,
            runId,
          ]);
          if (v2) throw new Error(`updateWorkflowResults does not support storage v2 runs (run ${runId})`);
          assertWorkflowStepGuard({ snapshot: null, stepId, startGuard, completionGuard });
          return {};
        }

        const existingSnapshot = existingSnapshotResult.snapshot;
        const snapshot: WorkflowRunState = restoreToolArgsOrder(
          typeof existingSnapshot === 'string' ? JSON.parse(existingSnapshot) : existingSnapshot,
        );
        assertWorkflowStepGuard({ snapshot, stepId, startGuard, completionGuard });

        if (completionGuard?.pruneOnly) {
          snapshot.context[stepId] = {
            ...result,
            metadata: { ...snapshot.context[stepId]?.metadata, ...result.metadata, __continuationStarted: true },
          };
        } else {
          // Merge the new step result using element-wise array merging
          // (critical for concurrent foreach iteration results)
          mergeWorkflowStepResult({ snapshot, stepId, result, requestContext, state });
        }
        const previous = startGuard?.previousStep;
        const previousResult = previous && snapshot.context[previous.stepId];
        if (
          previous &&
          previous.stepId !== stepId &&
          previousResult?.status === 'success' &&
          previousResult.metadata?.startedBy === previous.eventId
        ) {
          snapshot.context[previous.stepId] = {
            ...previous.result,
            metadata: { ...previousResult.metadata, ...previous.result.metadata, __continuationStarted: true },
          };
        }

        // Upsert the snapshot within the same transaction
        const now = new Date();
        const sanitizedSnapshot = toRunJson(snapshot);
        await t.none(
          `INSERT INTO ${tableName}
           (workflow_name, run_id, snapshot, "createdAt", "updatedAt", "createdAtZ", "updatedAtZ")
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (workflow_name, run_id) DO UPDATE
           SET snapshot = $3, "updatedAt" = $5, "updatedAtZ" = $7`,
          [workflowName, runId, sanitizedSnapshot, now, now, now, now],
        );

        return snapshot.context;
      });
    } catch (error) {
      if (isRunFenceConflictError(error) || isWorkflowStepConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_WORKFLOW_RESULTS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
            stepId,
          },
        },
        error,
      );
    }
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
    const fence = resolveRunFence(this, explicitFence, runId);
    // Before BEGIN is confirmed (v2 or no version): the fence check (FOR SHARE) and the run lock
    // (FOR UPDATE); neither writes. A storage v1 call keeps main's awaited BEGIN.
    const txOptions = storageVersion === 1 ? undefined : READ_ONLY_UNTIL_BEGIN;
    try {
      // Use a transaction with row-level locking to ensure atomicity
      return await this.#db.client.tx(async t => {
        if (storageVersion !== 1) {
          // Three round trips: the fence check with the lock, the UPDATE, then COMMIT, because
          // materializing the run may read a state base on `t` after the UPDATE.
          const [run] = await runFencedFlight(
            t,
            this.#runOwnersTable(),
            fence,
            'updateWorkflowState',
            () =>
              [
                t.oneOrNone<{ header: WorkflowRunHeader }>(
                  `SELECT header FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
                  [workflowName, runId],
                ),
              ] as const,
          );
          if (run) {
            const { expectedStatus, ...patch } = opts;
            if (!matchesExpectedWorkflowStatus(run.header.status, expectedStatus)) {
              return undefined;
            }
            const header = { ...run.header, ...patch };
            const now = new Date();
            // The header lock is held, so this statement sees every append committed before it.
            const { entries, stepGraph } = await t.one<{ entries: EntryRow[]; stepGraph: unknown }>(
              `UPDATE ${this.#runsTable()} r
               SET header = $3::jsonb, status = $4, "updatedAt" = $5, "updatedAtZ" = $6
               WHERE r.workflow_name = $1 AND r.run_id = $2
               RETURNING ${this.#entriesSql('r')} AS entries, ${storedStepGraphSql('r')} AS "stepGraph"`,
              [workflowName, runId, toPgJson(header), header.status, now, now],
            );
            return this.#materializeRun(t, withStoredStepGraph(header, stepGraph), entries);
          }
          if (storageVersion === 2) return undefined;
        } else if (fence) {
          await assertRunFence(t, this.#runOwnersTable(), fence, 'updateWorkflowState');
        }

        const tableName = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) });

        // Load existing snapshot within transaction with FOR UPDATE to lock the row
        // This prevents concurrent updates from reading stale data
        const existingSnapshotResult = await t.oneOrNone<{ snapshot: WorkflowRunState }>(
          `SELECT snapshot FROM ${tableName} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
          [workflowName, runId],
        );

        if (!existingSnapshotResult) {
          return undefined;
        }

        // Parse existing snapshot
        const existingSnapshot = existingSnapshotResult.snapshot;
        const snapshot = restoreToolArgsOrder(
          typeof existingSnapshot === 'string' ? JSON.parse(existingSnapshot) : existingSnapshot,
        );

        if (!snapshot || !snapshot?.context) {
          throw new Error(`Snapshot not found for runId ${runId}`);
        }

        // `expectedStatus` is a compare-and-set guard, not state. It is checked here, inside the
        // row lock, and stripped so it can never be merged into the persisted snapshot.
        const { expectedStatus, ...state } = opts;
        if (!matchesExpectedWorkflowStatus(snapshot.status, expectedStatus)) {
          return undefined;
        }

        // Merge the new options with the existing snapshot
        const updatedSnapshot = { ...snapshot, ...state };

        // Update the snapshot within the same transaction
        const sanitizedSnapshot = toRunJson(updatedSnapshot);
        const now = new Date();
        await t.none(
          `UPDATE ${tableName}
           SET snapshot = $1, "updatedAt" = $2, "updatedAtZ" = $3
           WHERE workflow_name = $4 AND run_id = $5`,
          [sanitizedSnapshot, now, now, workflowName, runId],
        );

        return updatedSnapshot;
      }, txOptions);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'UPDATE_WORKFLOW_STATE', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName,
            runId,
          },
        },
        error,
      );
    }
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
    try {
      const now = new Date();
      const createdAtValue = createdAt ? createdAt : now;
      const updatedAtValue = updatedAt ? updatedAt : now;
      // Sanitize the snapshot JSON to remove problematic Unicode sequences
      const sanitizedSnapshot = toRunJson(snapshot);
      // The guards sit on the upsert itself, so a concurrent write can't land between the check and
      // this write. An empty status list matches no status.
      const values: unknown[] = [
        workflowName,
        runId,
        resourceId,
        sanitizedSnapshot,
        createdAtValue,
        updatedAtValue,
        createdAtValue,
        updatedAtValue,
      ];
      const conditions: string[] = [];
      if (expectedStatus !== undefined) {
        values.push(Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus]);
        conditions.push(`${await this.#statusExpression('t.snapshot')} = ANY($${values.length}::text[])`);
      }
      if (expectedLastTriggerEventId !== undefined) {
        values.push(expectedLastTriggerEventId);
        conditions.push(
          `(${await this.#snapshotJsonExpression('t.snapshot')} -> 'appliedTriggerEventIds' ->> -1) IS NOT DISTINCT FROM $${values.length}::text`,
        );
      }
      const guard = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      const table = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) });
      // Only an update of the stored row: locked against a delete for the statement, so a run deleted
      // first isn't created again.
      const stored = requireStoredRun
        ? `EXISTS (SELECT 1 FROM ${table} WHERE workflow_name = $1 AND run_id = $2 FOR KEY SHARE)`
        : undefined;
      const resolvedFence = resolveRunFence(this, fence, runId);
      const upsert = (rows: string) =>
        `INSERT INTO ${table} AS t
                 (workflow_name, run_id, "resourceId", snapshot, "createdAt", "updatedAt", "createdAtZ", "updatedAtZ")
                 ${rows}
                 ON CONFLICT (workflow_name, run_id) DO UPDATE
                 SET "resourceId" = COALESCE($3, t."resourceId"), snapshot = $4, "updatedAt" = $6, "updatedAtZ" = $8${guard}
                 RETURNING 1 AS written`;
      if (!resolvedFence) {
        const rows = stored
          ? `SELECT $1, $2, $3, $4, $5, $6, $7, $8 WHERE ${stored}`
          : 'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)';
        return (await this.#db.client.oneOrNone(upsert(rows), values)) !== null;
      }
      const written = await runFencedStatement(
        this.#db.client,
        resolvedFence,
        'persistWorkflowSnapshot',
        `WITH ${runFenceCte(this.#runOwnersTable(), values.length + 1)},
         w AS (${upsert(`SELECT $1, $2, $3, $4, $5, $6, $7, $8 WHERE EXISTS (SELECT 1 FROM claim)${stored ? ` AND ${stored}` : ''}`)})
         ${fencedResultSql('w', '')}`,
        [...values, ...runFenceParams(resolvedFence)],
      );
      return written !== null;
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'PERSIST_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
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
    try {
      const statusExpr = await this.#statusExpression('snapshot');
      const v2 = `(SELECT status FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2)`;
      const v1 = `(SELECT ${statusExpr} FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })}
            WHERE "workflow_name" = $1 AND "run_id" = $2 ORDER BY "createdAt" DESC LIMIT 1)`;
      // Without a version, a storage v2 run's header first, then a v1 snapshot, as `loadWorkflowSnapshot` looks.
      const row = await this.#db.client.oneOrNone<{ status: unknown }>(
        `SELECT ${storageVersion === 1 ? v1 : storageVersion === 2 ? v2 : `COALESCE(${v2}, ${v1})`} AS status`,
        [workflowName, runId],
      );
      const status = row?.status;
      return (status ?? null) as WorkflowRunStatus | null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LOAD_WORKFLOW_RUN_STATUS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: { workflowName, runId },
        },
        error,
      );
    }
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
    try {
      if (storageVersion !== 1) {
        const run = await this.#db.client.oneOrNone<{ header: WorkflowRunHeader; entries: EntryRow[] }>(
          `SELECT ${storedHeaderSql('r')} AS header, ${this.#entriesSql('r')} AS entries
           FROM ${this.#runsTable()} r WHERE r.workflow_name = $1 AND r.run_id = $2`,
          [workflowName, runId],
        );
        if (run) return await this.#materializeRun(this.#db.client, run.header, run.entries);
        if (storageVersion === 2) return null;
      }
      const result = await this.#db.load<{ snapshot: WorkflowRunState }>({
        tableName: TABLE_WORKFLOW_SNAPSHOT,
        keys: { workflow_name: workflowName, run_id: runId },
      });

      return result ? restoreToolArgsOrder(result.snapshot) : null;
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LOAD_WORKFLOW_SNAPSHOT', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
        },
        error,
      );
    }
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
    try {
      const conditions: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (runId) {
        conditions.push(`run_id = $${paramIndex}`);
        values.push(runId);
        paramIndex++;
      }

      if (workflowName) {
        conditions.push(`workflow_name = $${paramIndex}`);
        values.push(workflowName);
        paramIndex++;
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const query = await this.#runsQuery({
        v1Where: storageVersion === 2 ? null : whereClause,
        v2Where: storageVersion === 1 ? null : whereClause,
        page: 'LIMIT 1',
      });

      const result = await this.#db.readClient.oneOrNone(query, values);

      if (!result) {
        return null;
      }

      return await this.#parseRun(this.#db.readClient, result);
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'GET_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            runId,
            workflowName: workflowName || '',
          },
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
    const resolvedFence = resolveRunFence(this, fence, runId);
    const expected = expectedStatus === undefined ? undefined : [expectedStatus].flat();
    const guarded = expected !== undefined || expectedGuardedOnlySnapshotId !== undefined;
    const matches = (record: { status: string | null; guardedOnlySnapshotId: string | null }) =>
      (!expected || expected.includes(record.status as WorkflowRunStatus)) &&
      (expectedGuardedOnlySnapshotId === undefined || record.guardedOnlySnapshotId === expectedGuardedOnlySnapshotId);
    const snapshotTable = getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) });
    try {
      if (storageVersion === 1) {
        // The guards sit on the delete itself, so a concurrent write can't land between the check
        // and the delete.
        const params: unknown[] = [runId, workflowName];
        let guard = '';
        if (expected) {
          params.push(expected);
          guard += ` AND ${await this.#statusExpression('snapshot')} = ANY($${params.length}::text[])`;
        }
        if (expectedGuardedOnlySnapshotId !== undefined) {
          params.push(expectedGuardedOnlySnapshotId);
          guard += ` AND ${await this.#snapshotFieldExpression('snapshot', 'guardedOnlySnapshotId')} = $${params.length}`;
        }
        const del = `DELETE FROM ${snapshotTable} WHERE run_id = $1 AND workflow_name = $2${guard}`;
        if (!resolvedFence) {
          await this.#db.client.none(del, params);
          return;
        }
        await runFencedStatement(
          this.#db.client,
          resolvedFence,
          'deleteWorkflowRunById',
          `WITH ${runFenceCte(this.#runOwnersTable(), params.length + 1)},
           w AS (${del} AND EXISTS (SELECT 1 FROM claim) RETURNING 1)
           ${fencedResultSql('w', '')}`,
          [...params, ...runFenceParams(resolvedFence)],
        );
        return;
      }
      const snapshotLock =
        guarded && storageVersion !== 2
          ? `SELECT ${await this.#statusExpression('snapshot')} AS status, ${await this.#snapshotFieldExpression('snapshot', 'guardedOnlySnapshotId')} AS "guardedOnlySnapshotId" FROM ${snapshotTable} WHERE run_id = $1 AND workflow_name = $2 FOR UPDATE`
          : undefined;
      // Before BEGIN is confirmed: the fence check (FOR SHARE) and the run lock (FOR UPDATE); neither writes.
      await this.#db.client.tx(async t => {
        // The storage v2 header is locked first: its row lock waits out an in-flight append, and the
        // entries delete, a later statement, then sees that append's entries. The runs built on
        // this one's state are detached while its entries can still be read. The v1 record is
        // locked like the header, so the record checked is the one deleted, and only once the
        // header's check passed: a delete the header refuses never waits on the v1 record.
        const [run] = await runFencedFlight(
          t,
          this.#runOwnersTable(),
          resolvedFence,
          'deleteWorkflowRunById',
          () =>
            [
              t.oneOrNone<{ stateShared: boolean; status: WorkflowRunStatus; guardedOnlySnapshotId: string | null }>(
                `SELECT "stateShared", status, header ->> 'guardedOnlySnapshotId' AS "guardedOnlySnapshotId" FROM ${this.#runsTable()} WHERE workflow_name = $1 AND run_id = $2 FOR UPDATE`,
                [workflowName, runId],
              ),
            ] as const,
        );
        if (guarded && run && !matches(run)) return;
        const snapshot = await this.#lockSnapshot(t, snapshotLock, { workflowName, runId });
        if (snapshot && !matches(snapshot)) return;
        if (run?.stateShared) await this.#detachStateChildren(t, workflowName, runId);
        // A row lock can't cover a row that isn't there yet, so a guarded delete only touches the
        // rows it locked and checked: a run stored after the lookup is not deleted unchecked.
        const tables = guarded
          ? [...(run ? [this.#runsTable(), this.#entriesTable()] : []), ...(snapshot ? [snapshotTable] : [])]
          : [this.#runsTable(), this.#entriesTable(), ...(storageVersion === 2 ? [] : [snapshotTable])];
        if (!tables.length) return;
        await runFlight(
          t,
          () =>
            tables.map(table =>
              t.none(`DELETE FROM ${table} WHERE run_id = $1 AND workflow_name = $2`, [runId, workflowName]),
            ),
          { commit: true },
        );
      }, READ_ONLY_UNTIL_BEGIN);
    } catch (error) {
      if (isRunFenceConflictError(error)) throw error;
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'DELETE_WORKFLOW_RUN_BY_ID', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            runId,
            workflowName,
          },
        },
        error,
      );
    }
  }

  /**
   * Lists v1 and storage v2 runs newest first, with optional filters and pagination. With
   * `summary`, each run's snapshot holds only `status`, `timestamp` and `parentWorkflow`.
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
    try {
      // v1 rows filter on their snapshot JSON, storage v2 runs on their header columns.
      const conditions: string[] = [];
      const v2Conditions: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (workflowName) {
        conditions.push(`workflow_name = $${paramIndex}`);
        v2Conditions.push(`workflow_name = $${paramIndex}`);
        values.push(workflowName);
        paramIndex++;
      }

      if (status) {
        // On jsonb columns PostgreSQL already rejects problematic Unicode escape sequences at
        // insert time, so the sanitizing regexp is a no-op there — and it prevents the planner
        // from using any index on the status field, forcing a sequential scan.
        // Legacy tables whose snapshot column is still json/text can contain those sequences,
        // so they keep the regexp_replace path:
        // - \u0000 (null character) fails the jsonb cast with 22P05 "unsupported Unicode escape sequence"
        // - \uD800-\uDFFF (unpaired surrogates) fail with "Unicode low surrogate must follow a high surrogate"
        // See: https://github.com/mastra-ai/mastra/issues/11563
        const snapshotType = await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, 'snapshot');
        const statusExpr =
          snapshotType === 'jsonb'
            ? `snapshot ->> 'status'`
            : `regexp_replace(snapshot::text, '\\\\u(0000|[Dd][89A-Fa-f][0-9A-Fa-f]{2})', '', 'g')::jsonb ->> 'status'`;
        conditions.push(`${statusExpr} = $${paramIndex}`);
        v2Conditions.push(`status = $${paramIndex}`);
        values.push(status);
        paramIndex++;
      }

      if (resourceId) {
        const hasResourceId = await this.#db.hasColumn(TABLE_WORKFLOW_SNAPSHOT, 'resourceId');
        if (hasResourceId) {
          conditions.push(`"resourceId" = $${paramIndex}`);
        } else {
          this.logger?.warn?.(`[${TABLE_WORKFLOW_SNAPSHOT}] resourceId column not found. Skipping resourceId filter.`);
        }
        v2Conditions.push(`"resourceId" = $${paramIndex}`);
        values.push(resourceId);
        paramIndex++;
      }

      if (threadId) {
        // The thread id lives inside the snapshot JSON, not in a column. Push the filter
        // down only on jsonb columns, where the expression (and its backing index) can be
        // evaluated; legacy json/text snapshot columns skip it. Skipping only returns a
        // superset — callers (Agent.listSuspendedRuns) re-verify the thread id in-process.
        // Storage v2 runs keep the thread id in a header column, set on every write.
        const snapshotType = await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, 'snapshot');
        if (snapshotType === 'jsonb') {
          conditions.push(`${WORKFLOW_SNAPSHOT_THREAD_ID_EXPR} = $${paramIndex}`);
        } else {
          this.logger?.warn?.(`[${TABLE_WORKFLOW_SNAPSHOT}] snapshot column is not jsonb. Skipping threadId filter.`);
        }
        v2Conditions.push(`"threadId" = $${paramIndex}`);
        values.push(threadId);
        paramIndex++;
      }

      if (fromDate) {
        conditions.push(`"createdAt" >= $${paramIndex}`);
        v2Conditions.push(`"createdAt" >= $${paramIndex}`);
        values.push(fromDate);
        paramIndex++;
      }

      if (toDate) {
        conditions.push(`"createdAt" <= $${paramIndex}`);
        v2Conditions.push(`"createdAt" <= $${paramIndex}`);
        values.push(toDate);
        paramIndex++;
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const v2WhereClause = v2Conditions.length > 0 ? `WHERE ${v2Conditions.join(' AND ')}` : '';

      const usePagination = typeof perPage === 'number' && typeof page === 'number';
      const normalizedPerPage = usePagination ? normalizePerPage(perPage, Number.MAX_SAFE_INTEGER) : 0;
      const offset = usePagination ? page! * normalizedPerPage : 0;

      // In summary mode only read the summary fields out of the snapshot so large snapshots aren't transferred.
      // Legacy json/text columns get the same sanitizing path as the status filter so bad escapes can't fail the list.
      let v1Snapshot = 'snapshot';
      if (summary) {
        const snapshotType = await this.#db.getColumnType(TABLE_WORKFLOW_SNAPSHOT, 'snapshot');
        const snapshotJson =
          snapshotType === 'jsonb'
            ? 'snapshot'
            : `regexp_replace(snapshot::text, '\\\\u(0000|[Dd][89A-Fa-f][0-9A-Fa-f]{2})', '', 'g')::jsonb`;
        v1Snapshot = summarySnapshotSql(snapshotJson);
      }

      const query = await this.#runsQuery({
        v1Where: whereClause,
        v2Where: v2WhereClause,
        v1Snapshot,
        summary,
        page: usePagination ? `LIMIT $${paramIndex} OFFSET $${paramIndex + 1}` : '',
      });

      const queryValues = usePagination ? [...values, normalizedPerPage, offset] : values;

      const result = await this.#db.client.manyOrNone(query, queryValues);

      const runs = await Promise.all((result || []).map(row => this.#parseRun(this.#db.client, row)));

      let total = 0;
      if (usePagination) {
        total = offset + runs.length;
        if (runs.length === normalizedPerPage || (runs.length === 0 && offset > 0)) {
          const countResult = await this.#db.client.one(
            `SELECT (SELECT COUNT(*) FROM ${getTableName({ indexName: TABLE_WORKFLOW_SNAPSHOT, schemaName: getSchemaName(this.#schema) })} ${whereClause})
               + (SELECT COUNT(*) FROM ${this.#runsTable()} ${v2WhereClause}) AS count`,
            values,
          );
          total = Number(countResult.count);
        }
      }

      return { runs, total: total || runs.length };
    } catch (error) {
      throw new MastraError(
        {
          id: createStorageErrorId('PG', 'LIST_WORKFLOW_RUNS', 'FAILED'),
          domain: ErrorDomain.STORAGE,
          category: ErrorCategory.THIRD_PARTY,
          details: {
            workflowName: workflowName || 'all',
          },
        },
        error,
      );
    }
  }
}
