import type { DataListSort } from '@/ds/components/DataList';

export type TracesListViewTrace = {
  traceId: string;
  /** Required for branch rows; absent on plain trace rows (which are root-rooted). */
  spanId?: string | null;
  /** `null`/missing → root span. Drives the Kind column's icon (top-level trace vs nested branch). */
  parentSpanId?: string | null;
  name: string;
  entityType?: string | null;
  entityId?: string | null;
  entityName?: string | null;
  threadId?: string | null;
  resourceId?: string | null;
  environment?: string | null;
  /** Model and provider of a model span; only span rows carry them. */
  model?: string | null;
  provider?: string | null;
  status?: string | null;
  /** How the span or the trace's root span ended (`success`, `limit`, …); absent when not recorded. */
  outcome?: string | null;
  stopReason?: string | null;
  stopReasonContext?: Record<string, unknown> | null;
  /** Server-rendered preview of `input`. Present on lightweight rows, which omit `input` itself. */
  inputPreview?: string | null;
  input?: unknown;
  /** Server-rendered preview of the root span's output. */
  outputPreview?: string;
  /** Server-rendered preview of the root span's error. Shown in place of the output when `status` is `'error'`. */
  errorPreview?: string;
  metadata?: Record<string, unknown> | null;
  startedAt?: Date | string | null;
  endedAt?: Date | string | null;
  /** The root span's time to first chunk; `null` when it never streamed one. */
  timeToFirstChunkMs?: number | null;
  /** The root span's time to first token; `null` when its model never produced one. */
  timeToFirstTokenMs?: number | null;
  /** Thread rows only: every trace in the thread, regardless of the listed time range. */
  traceCount?: number;
  createdAt: Date | string;
};

/** Columns the list can be ordered by, named like the query `orderBy` fields. */
export type TracesListSortField = 'startedAt' | 'timeToFirstChunkMs' | 'timeToFirstTokenMs';
export type TracesListSort = { field: TracesListSortField; direction: DataListSort };

/** A failed row whose full error the host can draw in the row's hover card. */
export type TracesListErrorRow = { traceId: string; spanId: string; errorPreview: string };
