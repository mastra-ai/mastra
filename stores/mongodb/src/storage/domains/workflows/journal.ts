import { summarizeStepResult } from '@mastra/core/storage';
import type {
  StatePatchOp,
  StateRef,
  StateVersion,
  StepResultSummary,
  StoredStateColumns,
  StoredWorkflowRunHeader,
  WorkflowRunEntry,
  WorkflowRunHeader,
} from '@mastra/core/storage';
import { safeStringify } from '@mastra/core/utils/safe-stringify';
import type { StepResult, WorkflowRunStatus } from '@mastra/core/workflows';
import type { ObjectId } from 'mongodb';

// Storage v2 documents. Headers and payloads are JSON strings, not BSON: a string has no nesting
// limit, takes keys with `.` and `$`, and reads back as the JSON the other stores return.

/** One document per run. Every write of the run updates it, so two writes of one run conflict. */
export interface RunDocument extends StoredStateColumns {
  _id: { workflowName: string; runId: string };
  workflow_name: string;
  run_id: string;
  resourceId?: string | null;
  threadId?: string | null;
  status: WorkflowRunStatus;
  header: string;
  lastSeq: number;
  startStateSeq: number;
  /** Set once another run builds on this run's state, or a draft of it is written. */
  stateShared: boolean;
  runToken: string;
  /** Only there to be changed, by the writes that must conflict on this run. */
  writes: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface EntryDocument {
  _id: ObjectId;
  workflow_name: string;
  run_id: string;
  seq: number;
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  /** Absent when the value was undefined, as opposed to JSON null. */
  payload?: string;
  /** The `seq` of the step's first entry, on an entry that replaced it. */
  first_seq?: number;
  /** A step result's `status`, and `summarizeStepResult` of it, to read them without the payload. */
  status?: string;
  summary?: string;
  /** Reads add `metadata.__continuationStarted` to the result, which stays as it was written. */
  continued?: true;
  /** The run a `state-base` entry names. */
  base?: { workflowName: string; runId: string };
  /** The version a `state-draft` entry builds on. */
  on?: StateVersion;
}

/** An entry as a write gives it. A `continued` step has no payload: its stored entry is marked. */
export interface EntryInput {
  kind: WorkflowRunEntry['kind'];
  step_id: string | null;
  payload?: unknown;
  continued?: true;
}

/** The state fields of a storage v2 write. */
export interface StateWrite {
  state?: Record<string, any>;
  stateBase?: StateRef;
  statePatch?: StatePatchOp[];
}

/** A `state-draft` entry's payload. */
export type DraftPayload = { state: Record<string, any> } | { on: StateVersion; ops: StatePatchOp[] };

export interface RunKey {
  workflowName: string;
  runId: string;
}

/** The run fields of a storage v2 write that gives the header. */
export interface RunWrite extends RunKey {
  resourceId?: string;
  threadId?: string;
  header: WorkflowRunHeader;
}

/** A header-less append: the run as stored after it, and whether its header patch applied. */
export interface HeaderlessAppend {
  run: RunDocument;
  headerApplied: boolean;
}

type JournalStepResult = StepResult<any, any, any, any>;

export const STEP_KINDS: EntryDocument['kind'][] = ['step', 'step-patch'];

export function entryKey({ workflowName, runId }: RunKey): Pick<EntryDocument, 'workflow_name' | 'run_id'> {
  return { workflow_name: workflowName, run_id: runId };
}

/** The document fields `run` gives. An omitted resource keeps the stored one, an omitted thread clears it. */
export function headerFields({ header, resourceId, threadId }: RunWrite) {
  return {
    header: safeStringify(header),
    status: header.status,
    threadId: threadId ?? null,
    ...(resourceId !== undefined && { resourceId }),
  };
}

/**
 * The entries a storage v2 write adds: one per step, in order, then one per step patch, then the
 * state or state base (a checkpoint with neither starts the state over at `{}`), then the state
 * patch unless a full state was given.
 */
export function journalEntries(
  steps: Record<string, JournalStepResult>,
  { state, stateBase, statePatch }: StateWrite,
  checkpoint: boolean,
  stepPatches: Record<string, StatePatchOp[]> = {},
): EntryInput[] {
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

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The fields of an entry's document that come from its value. */
export function entryFields({ kind, step_id, payload }: EntryInput): Partial<EntryDocument> {
  const fields: Partial<EntryDocument> = { kind, step_id };
  if (payload === undefined) return fields;
  fields.payload = safeStringify(payload);
  if (kind === 'step' && isObject(payload)) {
    fields.status = payload.status;
    fields.summary = safeStringify(summarizeStepResult(payload as StepResultSummary));
  } else if (kind === 'state-base') {
    const { workflowName, runId } = payload as StateRef;
    fields.base = { workflowName, runId };
  } else if (kind === 'state-draft' && 'on' in (payload as DraftPayload)) {
    fields.on = (payload as { on: StateVersion }).on;
  }
  return fields;
}

/** A step entry's stored result, or its summary when the document was read without the payload. */
export function entryResult({ payload, summary, continued }: EntryDocument): JournalStepResult | undefined {
  const json = payload ?? summary;
  if (json === undefined) return undefined;
  const result = JSON.parse(json);
  if (!continued) return result;
  const metadata = isObject(result.metadata) ? result.metadata : {};
  return { ...result, metadata: { ...metadata, __continuationStarted: true } };
}

/** Entry documents as journal entries, in `seq` order. */
export function toEntries(docs: EntryDocument[]): WorkflowRunEntry[] {
  return [...docs]
    .sort((a, b) => a.seq - b.seq)
    .map((doc): WorkflowRunEntry => {
      const { seq, kind } = doc;
      if (kind === 'step') {
        const result = entryResult(doc);
        return { seq, kind, stepId: doc.step_id!, result, ...(doc.first_seq != null && { firstSeq: doc.first_seq }) };
      }
      const payload = JSON.parse(doc.payload!);
      switch (kind) {
        case 'step-patch':
          return { seq, kind, stepId: doc.step_id!, ops: payload };
        case 'state':
          return { seq, kind, state: payload };
        case 'state-patch':
          return { seq, kind, ops: payload };
        case 'state-base':
          return { seq, kind, base: payload };
        case 'state-draft':
          return { seq, kind, ...(payload as DraftPayload) };
      }
    });
}

export function stateColumnsOf(run: StoredStateColumns): StoredStateColumns {
  const { stateSeq, statePatchCount, statePatchBytes, stateBytes } = run;
  return { stateSeq, statePatchCount, statePatchBytes, stateBytes };
}

export function toStoredHeader(run: RunDocument): StoredWorkflowRunHeader & { runToken: string } {
  return {
    header: JSON.parse(run.header) as WorkflowRunHeader,
    lastSeq: run.lastSeq,
    startStateSeq: run.startStateSeq,
    runToken: run.runToken,
    ...stateColumnsOf(run),
  };
}
