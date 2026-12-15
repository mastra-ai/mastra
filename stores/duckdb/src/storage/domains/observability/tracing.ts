import type {
  CreateSpanArgs,
  GetSpanArgs,
  GetSpanResponse,
  GetSpansArgs,
  GetSpansResponse,
  GetRootSpanArgs,
  GetRootSpanResponse,
  GetTraceArgs,
  GetTraceResponse,
  GetTraceLightResponse,
  LightSpanRecord,
  ListBranchesArgs,
  ListBranchesResponse,
  ListTracesArgs,
  ListTracesLightResponse,
  ListTracesResponse,
  BatchCreateSpansArgs,
  BatchDeleteTracesArgs,
  SpanRecord,
} from '@mastra/core/storage';
import {
  BRANCH_SPAN_TYPES,
  computeTraceStatus,
  getStringAttribute,
  listBranchesArgsSchema,
  listTracesArgsSchema,
  toTraceSpans,
} from '@mastra/core/storage';
import type { DuckDBConnection } from '../../db/index';
import { buildWhereClause, buildOrderByClause, buildPaginationClause } from './filters';
import {
  v,
  jsonV,
  payloadJsonV,
  parseJson,
  parseJsonArray,
  toDate,
  toDateOrNull,
  normalizeTags,
  JSON_NULL_PLACEHOLDER,
  SPAN_PAYLOAD_COLUMNS,
  apiPreview,
  previewFromPayload,
  timeRangeOf,
} from './helpers';
import { assertDeltaPollingEnabled, deltaPollingFeatureEnabled, encodeDeltaCursor, validateCursorId } from './polling';
import { storedPreview as buildStoredPreview, needsPreview } from './preview-compat';

// ============================================================================
// Columns & Reconstruction
// ============================================================================

const COLUMNS = [
  'eventType',
  'timestamp',
  'cursorId',
  'traceId',
  'spanId',
  'parentSpanId',
  'name',
  'spanType',
  'isEvent',
  'endedAt',
  'timeToFirstChunkMs',
  'externalParentSpanId',
  'resumedFromSpanId',
  'model',
  'provider',
  'outcome',
  'stopReason',
  'timeToFirstTokenMs',
  'errorCount',
  'stopReasonContext',
  'experimentId',
  'entityType',
  'entityId',
  'entityName',
  'entityVersionId',
  'parentEntityVersionId',
  'rootEntityVersionId',
  'parentEntityType',
  'parentEntityId',
  'parentEntityName',
  'rootEntityType',
  'rootEntityId',
  'rootEntityName',
  'userId',
  'organizationId',
  'resourceId',
  'runId',
  'sessionId',
  'threadId',
  'requestId',
  'environment',
  'source',
  'serviceName',
  'attributes',
  'metadata',
  'tags',
  'scope',
  'links',
  'input',
  'output',
  'error',
  'requestContext',
  'inputPreview',
  'outputPreview',
  'errorPreview',
  'hasInputPayload',
  'hasOutputPayload',
  'hasErrorPayload',
] as const;

const COLUMNS_SQL = COLUMNS.join(', ');

const PAYLOAD_COLUMN_SET: ReadonlySet<string> = new Set(SPAN_PAYLOAD_COLUMNS);

/**
 * Reconstruction query uses `arg_max(field, timestamp) FILTER (WHERE field IS NOT NULL)`
 * so that the final end event supplies the terminal span fields without wiping
 * stable values emitted on the start event. Payload columns also skip the JSON
 * `null` placeholder, which stands in for a missing value.
 */
function argMaxNonNull(col: string): string {
  const placeholder = PAYLOAD_COLUMN_SET.has(col) ? ` AND ${col} <> '${JSON_NULL_PLACEHOLDER}'` : '';
  return `arg_max(${col}, timestamp) FILTER (WHERE ${col} IS NOT NULL${placeholder}) as ${col}`;
}

/** The payload column each stored preview column describes, and its payload-presence flag. */
const PREVIEW_PAYLOADS = [
  ['inputPreview', 'input', 'hasInputPayload'],
  ['outputPreview', 'output', 'hasOutputPayload'],
  ['errorPreview', 'error', 'hasErrorPayload'],
] as const;

/**
 * Select the preview from the latest event carrying its payload (or an explicit preview).
 * Wrapping the preview preserves NULL on that event instead of reviving an older preview.
 * The stored presence flag tells blank content from a payload-less event without reading the
 * payload. Rows written before the flag (NULL) always qualify: their NULL preview sends the span
 * to {@link fillMissingReconstructedPreviews}, which rebuilds it from the payloads.
 */
const RECONSTRUCT_PREVIEWS_SQL = PREVIEW_PAYLOADS.map(
  ([preview, , present]) =>
    `(coalesce(arg_max(struct_pack(value := ${preview}), timestamp) FILTER (WHERE coalesce(${present}, true) OR ${preview} <> ''), arg_max(struct_pack(value := ${preview}), timestamp))).value as ${preview}`,
).join(',\n    ');

const SPAN_RECONSTRUCT_SELECT = `
  SELECT
    traceId, spanId,
    ${argMaxNonNull('name')},
    ${argMaxNonNull('spanType')},
    ${argMaxNonNull('parentSpanId')},
    ${argMaxNonNull('isEvent')},
    coalesce(min(timestamp) FILTER (WHERE eventType = 'start'), min(timestamp)) as startedAt,
    ${argMaxNonNull('endedAt')},
    ${argMaxNonNull('experimentId')},
    ${argMaxNonNull('entityType')},
    ${argMaxNonNull('entityId')},
    ${argMaxNonNull('entityName')},
    ${argMaxNonNull('entityVersionId')},
    ${argMaxNonNull('parentEntityVersionId')},
    ${argMaxNonNull('rootEntityVersionId')},
    ${argMaxNonNull('parentEntityType')},
    ${argMaxNonNull('parentEntityId')},
    ${argMaxNonNull('parentEntityName')},
    ${argMaxNonNull('rootEntityType')},
    ${argMaxNonNull('rootEntityId')},
    ${argMaxNonNull('rootEntityName')},
    ${argMaxNonNull('userId')},
    ${argMaxNonNull('organizationId')},
    ${argMaxNonNull('resourceId')},
    ${argMaxNonNull('runId')},
    ${argMaxNonNull('sessionId')},
    ${argMaxNonNull('threadId')},
    ${argMaxNonNull('requestId')},
    ${argMaxNonNull('environment')},
    ${argMaxNonNull('source')},
    ${argMaxNonNull('serviceName')},
    ${argMaxNonNull('attributes')},
    ${argMaxNonNull('metadata')},
    ${argMaxNonNull('tags')},
    ${argMaxNonNull('scope')},
    ${argMaxNonNull('links')},
    ${argMaxNonNull('input')},
    ${argMaxNonNull('output')},
    ${argMaxNonNull('error')},
    ${argMaxNonNull('requestContext')},
    ${argMaxNonNull('externalParentSpanId')},
    ${argMaxNonNull('resumedFromSpanId')},
    ${argMaxNonNull('model')},
    ${argMaxNonNull('provider')},
    ${argMaxNonNull('outcome')},
    ${argMaxNonNull('stopReason')},
    ${argMaxNonNull('timeToFirstTokenMs')},
    ${argMaxNonNull('errorCount')},
    ${argMaxNonNull('stopReasonContext')}
  FROM span_events
`;

/** Lightweight variant — only timeline-relevant columns. */
const SPAN_RECONSTRUCT_SELECT_LIGHT = `
  SELECT
    traceId, spanId,
    ${argMaxNonNull('name')},
    ${argMaxNonNull('spanType')},
    ${argMaxNonNull('parentSpanId')},
    ${argMaxNonNull('isEvent')},
    coalesce(min(timestamp) FILTER (WHERE eventType = 'start'), min(timestamp)) as startedAt,
    ${argMaxNonNull('endedAt')},
    ${argMaxNonNull('entityType')},
    ${argMaxNonNull('entityId')},
    ${argMaxNonNull('entityName')},
    ${argMaxNonNull('error')},
    ${argMaxNonNull('outcome')},
    ${argMaxNonNull('stopReason')},
    ${argMaxNonNull('stopReasonContext')}
  FROM span_events
`;

/**
 * Lightweight list variant — also reconstructs `metadata` for the list's
 * configurable columns and the stored previews (see {@link RECONSTRUCT_PREVIEWS_SQL}),
 * so the list never ships the payload blobs to the caller.
 */
const SPAN_RECONSTRUCT_SELECT_LIGHT_LIST = `
  SELECT
    traceId, spanId,
    ${argMaxNonNull('name')},
    ${argMaxNonNull('spanType')},
    ${argMaxNonNull('parentSpanId')},
    ${argMaxNonNull('isEvent')},
    coalesce(min(timestamp) FILTER (WHERE eventType = 'start'), min(timestamp)) as startedAt,
    ${argMaxNonNull('endedAt')},
    ${argMaxNonNull('entityType')},
    ${argMaxNonNull('entityId')},
    ${argMaxNonNull('entityName')},
    ${argMaxNonNull('threadId')},
    ${argMaxNonNull('resourceId')},
    ${argMaxNonNull('error')},
    ${argMaxNonNull('outcome')},
    ${argMaxNonNull('stopReason')},
    ${argMaxNonNull('stopReasonContext')},
    ${argMaxNonNull('metadata')},
    ${RECONSTRUCT_PREVIEWS_SQL},
    min(timestamp) AS firstEventAt,
    max(timestamp) AS lastEventAt
  FROM span_events
`;

/**
 * Which reconstructed columns each post-aggregation filter key can reference.
 * `status` is derived from endedAt + error (see buildWhereClause).
 */
const POSTAGG_FILTER_COLUMNS: Record<string, string[]> = {
  status: ['endedAt', 'error'],
  endedAt: ['endedAt'],
  tags: ['tags'],
  metadata: ['metadata'],
  scope: ['scope'],
};

/**
 * Narrow reconstruction used by the slow list paths to evaluate
 * post-aggregation filters and ordering before pagination. Includes only the
 * columns the active filters and order field actually reference, so the
 * full-set aggregate never decompresses the heavy JSON payload columns
 * (attributes, links, input, output, requestContext) and skips even the
 * cheaper JSON columns (tags/metadata/scope) unless a filter needs them.
 */
function buildPostAggReconstructSelect(postAgg: Record<string, unknown>, orderByField: string): string {
  const columns = new Set<string>();
  if (orderByField === 'endedAt') columns.add('endedAt');
  for (const key of Object.keys(postAgg)) {
    for (const column of POSTAGG_FILTER_COLUMNS[key] ?? []) {
      columns.add(column);
    }
  }
  const argMaxCols = [...columns].map(col => `${argMaxNonNull(col)},`).join('\n    ');
  return `
  SELECT
    traceId, spanId,
    ${argMaxCols}
    coalesce(min(timestamp) FILTER (WHERE eventType = 'start'), min(timestamp)) as startedAt
  FROM span_events
`;
}

/**
 * Reconstruct the spans of one list page, reading payload columns only for
 * the page's own events.
 *
 * Two queries:
 *   1. `anchorSql` (a `WITH ...` prefix defining `anchorCte`) picks the page's
 *      `(traceId, spanId)` anchors, and a narrow pass over `traceId`, `spanId`
 *      and `timestamp` finds the exact time range of their events.
 *   2. Reconstruction scans only that range for exactly those anchors.
 *
 * The `(traceId, spanId) IN (...)` semi-join cannot be pushed into the table
 * scan, so without a range DuckDB decompresses every payload column of every
 * row it reads. A lower bound alone (the earliest anchor) prunes nothing for
 * the oldest pages, which then read the whole table and can run out of memory.
 * Both bounds are passed as literal parameters so they always reach the scan
 * as plain range filters that zone maps can prune on.
 *
 * Anchors and bounds are frozen after the first query, so spans written in
 * between cannot change which rows are on the page. An event a page span
 * receives in between is left for the next read, as if the page had been
 * read a moment earlier.
 */
async function reconstructAnchoredPage(
  db: DuckDBConnection,
  anchorSql: string,
  anchorCte: string,
  params: unknown[],
  reconstructSelect: string,
  orderBySql: string,
): Promise<Record<string, unknown>[]> {
  const anchors = await db.query<{ traceId: string; spanId: string; minTs: Date; maxTs: Date }>(
    `
      ${anchorSql}
      SELECT anchors.traceId, anchors.spanId, bounds.minTs, bounds.maxTs
      FROM ${anchorCte} AS anchors,
        (
          SELECT min(timestamp) AS minTs, max(timestamp) AS maxTs
          FROM span_events
          WHERE (traceId, spanId) IN (SELECT traceId, spanId FROM ${anchorCte})
        ) AS bounds
    `,
    params,
  );
  if (anchors.length === 0) return [];

  const { minTs, maxTs } = anchors[0]!;
  const anchorValues = anchors.map(() => '(?, ?)').join(', ');
  return db.query(
    `
      ${reconstructSelect}
      WHERE timestamp >= ? AND timestamp <= ?
        AND (traceId, spanId) IN (SELECT * FROM (VALUES ${anchorValues}))
      GROUP BY traceId, spanId
      ${orderBySql}
    `,
    [minTs, maxTs, ...anchors.flatMap(anchor => [anchor.traceId, anchor.spanId])],
  );
}

/**
 * Same time-bound trick as {@link reconstructAnchoredPage}, but with the bound
 * precomputed in JS and passed as a `?` parameter. The delta-poll query shape
 * references its candidate CTE multiple times, which makes DuckDB materialize
 * it and lose the dynamic-filter pushdown a scalar subquery bound relies on —
 * a literal parameter always reaches the scan as a plain range filter.
 */
function reconstructForAnchorsWithBoundParam(reconstructSelect: string, anchorCte: string): string {
  return `
    ${reconstructSelect}
    WHERE timestamp >= ?
      AND (traceId, spanId) IN (SELECT traceId, spanId FROM ${anchorCte})
    GROUP BY traceId, spanId`;
}

/**
 * Event spans are point-in-time, so they end at the instant they start. Rows
 * written before event spans carried an end time have a null endedAt.
 */
function rowEndedAt(row: Record<string, unknown>): Date | null {
  if (row.isEvent) return toDate(row.startedAt);
  return toDateOrNull(row.endedAt);
}

function rowToLightSpanRecord(row: Record<string, unknown>): LightSpanRecord {
  return {
    traceId: row.traceId as string,
    spanId: row.spanId as string,
    name: row.name as string,
    spanType: row.spanType as LightSpanRecord['spanType'],
    parentSpanId: (row.parentSpanId as string) ?? null,
    isEvent: row.isEvent as boolean,
    startedAt: toDate(row.startedAt),
    endedAt: rowEndedAt(row),
    entityType: (row.entityType as LightSpanRecord['entityType']) ?? null,
    entityId: (row.entityId as string) ?? null,
    entityName: (row.entityName as string) ?? null,
    error: parseJson(row.error),
    outcome: (row.outcome as string) ?? null,
    stopReason: (row.stopReason as string) ?? null,
    stopReasonContext: parseJson(row.stopReasonContext) as Record<string, unknown> | null,
    createdAt: toDate(row.startedAt), // DuckDB event-sourced — use startedAt as proxy
    updatedAt: rowEndedAt(row),
  };
}

/**
 * Builds the previews of spans written before previews were stored (NULL after
 * {@link RECONSTRUCT_PREVIEWS_SQL}) from those spans' reconstructed payloads. Runs only while such
 * spans are on the page.
 */
async function fillMissingReconstructedPreviews(db: DuckDBConnection, rows: Record<string, unknown>[]): Promise<void> {
  const flagged = rows.filter(row => PREVIEW_PAYLOADS.some(([preview]) => needsPreview(row[preview])));
  if (flagged.length === 0) return;

  const traceIds = [...new Set(flagged.map(row => row.traceId as string))];
  const [minTs, maxTs] = timeRangeOf(flagged.flatMap(row => [row.firstEventAt, row.lastEventAt] as Date[]));
  const payloads = await db.query<Record<string, unknown>>(
    `SELECT traceId, spanId, ${PREVIEW_PAYLOADS.map(([, payload]) => argMaxNonNull(payload)).join(', ')}
     FROM span_events
     WHERE timestamp BETWEEN ? AND ?
       AND traceId IN (${traceIds.map(() => '?').join(', ')})
       AND (traceId, spanId) IN (SELECT * FROM (VALUES ${flagged.map(() => '(?, ?)').join(', ')}))
     GROUP BY traceId, spanId`,
    [minTs, maxTs, ...traceIds, ...flagged.flatMap(row => [row.traceId, row.spanId])],
  );
  const byKey = new Map(payloads.map(payload => [`${payload.traceId}\u0000${payload.spanId}`, payload]));
  for (const row of flagged) {
    const payload = byKey.get(`${row.traceId}\u0000${row.spanId}`);
    for (const [preview, column] of PREVIEW_PAYLOADS) {
      if (needsPreview(row[preview])) row[preview] = previewFromPayload(payload?.[column] ?? null);
    }
  }
}

function rowToLightSpanRecordWithPreview(row: Record<string, unknown>): LightSpanRecord {
  const record = rowToLightSpanRecord(row);
  return {
    ...record,
    status: computeTraceStatus(record),
    threadId: (row.threadId as string) ?? null,
    resourceId: (row.resourceId as string) ?? null,
    metadata: parseJson(row.metadata) as Record<string, unknown> | null,
    inputPreview: apiPreview(row.inputPreview),
    outputPreview: apiPreview(row.outputPreview),
    errorPreview: apiPreview(row.errorPreview),
  };
}

function rowToSpanRecord(row: Record<string, unknown>): SpanRecord {
  const attributes = parseJson(row.attributes) as Record<string, unknown> | null;
  return {
    traceId: row.traceId as string,
    spanId: row.spanId as string,
    name: row.name as string,
    spanType: row.spanType as SpanRecord['spanType'],
    parentSpanId: (row.parentSpanId as string) ?? null,
    isEvent: row.isEvent as boolean,
    startedAt: toDate(row.startedAt),
    endedAt: rowEndedAt(row),
    externalParentSpanId: (row.externalParentSpanId as string) ?? null,
    resumedFromSpanId: (row.resumedFromSpanId as string) ?? null,
    model: (row.model as string) ?? getStringAttribute(attributes, 'model'),
    provider: (row.provider as string) ?? getStringAttribute(attributes, 'provider'),
    outcome: (row.outcome as string) ?? null,
    stopReason: (row.stopReason as string) ?? null,
    timeToFirstTokenMs: (row.timeToFirstTokenMs as number) ?? null,
    errorCount: (row.errorCount as number) ?? null,
    stopReasonContext: parseJson(row.stopReasonContext) as Record<string, unknown> | null,
    experimentId: (row.experimentId as string) ?? null,
    entityType: (row.entityType as SpanRecord['entityType']) ?? null,
    entityId: (row.entityId as string) ?? null,
    entityName: (row.entityName as string) ?? null,
    entityVersionId: (row.entityVersionId as string) ?? null,
    parentEntityVersionId: (row.parentEntityVersionId as string) ?? null,
    rootEntityVersionId: (row.rootEntityVersionId as string) ?? null,
    parentEntityType: (row.parentEntityType as SpanRecord['parentEntityType']) ?? null,
    parentEntityId: (row.parentEntityId as SpanRecord['parentEntityId']) ?? null,
    parentEntityName: (row.parentEntityName as SpanRecord['parentEntityName']) ?? null,
    rootEntityType: (row.rootEntityType as SpanRecord['rootEntityType']) ?? null,
    rootEntityId: (row.rootEntityId as SpanRecord['rootEntityId']) ?? null,
    rootEntityName: (row.rootEntityName as SpanRecord['rootEntityName']) ?? null,
    userId: (row.userId as string) ?? null,
    organizationId: (row.organizationId as string) ?? null,
    resourceId: (row.resourceId as string) ?? null,
    runId: (row.runId as string) ?? null,
    sessionId: (row.sessionId as string) ?? null,
    threadId: (row.threadId as string) ?? null,
    requestId: (row.requestId as string) ?? null,
    environment: (row.environment as string) ?? null,
    source: (row.source as string) ?? null,
    serviceName: (row.serviceName as string) ?? null,
    attributes,
    metadata: parseJson(row.metadata) as Record<string, unknown> | null,
    tags: parseJsonArray(row.tags) as string[] | null,
    scope: parseJson(row.scope) as Record<string, unknown> | null,
    links: parseJsonArray(row.links),
    input: parseJson(row.input) as Record<string, unknown> | null,
    output: parseJson(row.output) as Record<string, unknown> | null,
    error: parseJson(row.error) as Record<string, unknown> | null,
    requestContext: parseJson(row.requestContext) as Record<string, unknown> | null,
    createdAt: toDate(row.startedAt),
    updatedAt: null,
  };
}

function buildHasChildErrorClause(hasChildError: boolean | undefined, rootAlias: string): string {
  if (hasChildError === undefined) return '';
  // Run directly against raw span_events so we never pay for full-table reconstruction.
  const base = `SELECT 1 FROM span_events c WHERE c.traceId = ${rootAlias}.traceId AND c.spanId != ${rootAlias}.spanId AND c.error IS NOT NULL`;
  return hasChildError ? `EXISTS (${base})` : `NOT EXISTS (${base})`;
}

// ============================================================================
// listTraces / listBranches filter classification
// ============================================================================

/**
 * Filter keys that can be evaluated directly against raw `span_events` start
 * rows. These are stable scalar columns whose value on the start row matches
 * the reconstructed span value, so pushing them down before reconstruction is
 * observation-equivalent to reconstructing first and filtering after.
 */
const PREFILTER_KEYS = new Set([
  'traceId',
  'spanId',
  'parentSpanId',
  'name',
  'spanType',
  'source',
  'entityType',
  'entityId',
  'entityName',
  'entityVersionId',
  'experimentId',
  'userId',
  'organizationId',
  'resourceId',
  'runId',
  'sessionId',
  'threadId',
  'requestId',
  'environment',
  'serviceName',
]);

/**
 * Order-by fields whose start-row value matches the reconstructed root-span
 * value, so ordering inside the prefilter (before GROUP BY) yields the same
 * sequence as ordering on reconstructed rows. Anything outside this set must
 * fall back to the slow path so pagination stays correct.
 *
 * `endedAt` is intentionally excluded — start rows always have NULL `endedAt`,
 * so ordering by it on raw rows would compare NULLs and produce wrong pages.
 */
const SAFE_PREFILTER_ORDER_FIELDS = new Set(['startedAt']);

type DateRangeBounds = {
  start?: Date;
  startExclusive?: boolean;
  end?: Date;
  endExclusive?: boolean;
};

/**
 * Intersect the existing prefilter timestamp range with an incoming bound.
 * Each bound is an exact constraint on the start-row `timestamp`, so the
 * intersection is the **tighter** of the two on each side: the later `start`
 * wins, the earlier `end` wins. When two bounds tie on a side, the result is
 * exclusive if either input was exclusive (the union of exclusivity).
 *
 * Required for cases like `{ startedAt: { end: B }, endedAt: { end: C } }`:
 * both bound the start-row timestamp from above and we want `min(B, C)`,
 * regardless of insertion order.
 */
function intersectTimestampRange(existing: DateRangeBounds | undefined, incoming: DateRangeBounds): DateRangeBounds {
  if (!existing) return { ...incoming };
  const merged: DateRangeBounds = { ...existing };

  if (incoming.start !== undefined) {
    if (merged.start === undefined || incoming.start.getTime() > merged.start.getTime()) {
      merged.start = incoming.start;
      merged.startExclusive = incoming.startExclusive;
    } else if (incoming.start.getTime() === merged.start.getTime()) {
      merged.startExclusive = (merged.startExclusive ?? false) || (incoming.startExclusive ?? false);
    }
  }

  if (incoming.end !== undefined) {
    if (merged.end === undefined || incoming.end.getTime() < merged.end.getTime()) {
      merged.end = incoming.end;
      merged.endExclusive = incoming.endExclusive;
    } else if (incoming.end.getTime() === merged.end.getTime()) {
      merged.endExclusive = (merged.endExclusive ?? false) || (incoming.endExclusive ?? false);
    }
  }

  return merged;
}

/**
 * Split a span-anchor filter set into a `prefilter` half (pushed to raw
 * `span_events` start rows) and a `postAgg` half (applied after the
 * reconstruction GROUP BY). Used by both `listTraces` and `listBranches`.
 *
 * `hasChildError` is split out separately since it doesn't run via
 * `buildWhereClause` — `listTraces` wires it up via EXISTS, `listBranches`
 * never sees it (not in `branchesFilterSchema`).
 */
function partitionAnchorFilters(filters: Record<string, unknown>): {
  prefilter: Record<string, unknown>;
  postAgg: Record<string, unknown>;
  hasChildError: boolean | undefined;
} {
  const prefilter: Record<string, unknown> = {};
  const postAgg: Record<string, unknown> = {};
  let hasChildError: boolean | undefined;

  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined || value === null) continue;

    if (key === 'hasChildError') {
      if (typeof value === 'boolean') hasChildError = value;
      continue;
    }

    if (key === 'startedAt') {
      // startedAt == min(timestamp) on the start row, so a startedAt range is
      // exactly the start-row timestamp range. Intersect with anything already
      // pushed down (e.g. an endedAt-derived upper bound from a prior iter).
      prefilter.timestamp = intersectTimestampRange(
        prefilter.timestamp as DateRangeBounds | undefined,
        value as DateRangeBounds,
      );
      continue;
    }

    if (key === 'endedAt') {
      // endedAt lives on the end event and can only be checked after reconstruct.
      postAgg.endedAt = value;
      // Safe over-approximation: a span that started after `endedAt.end` can't
      // have ended before it, so `endedAt.end` is also a valid upper bound on
      // the start-row timestamp. Intersect with whatever's already there.
      const dateRange = value as DateRangeBounds;
      if (dateRange?.end) {
        prefilter.timestamp = intersectTimestampRange(prefilter.timestamp as DateRangeBounds | undefined, {
          end: dateRange.end,
          endExclusive: dateRange.endExclusive,
        });
      }
      continue;
    }

    if (PREFILTER_KEYS.has(key)) {
      prefilter[key] = value;
      continue;
    }

    // Everything that lands here (status, metadata, scope, tags, labels, ...)
    // depends on reconstructed values and runs after span reconstruction.
    postAgg[key] = value;
  }

  return { prefilter, postAgg, hasChildError };
}

// ============================================================================
// Row builder — used by both create and update
// ============================================================================

/**
 * A span event row to be inserted into the span_events table.
 *
 * `timestamp` is the event ordering key:
 *   - 'start' → the span's actual start time
 *   - 'end'   → the span's actual end time
 *
 * The reconstruction query derives `startedAt` from
 * `min(timestamp) FILTER (WHERE eventType = 'start')`.
 */
interface SpanEventRow {
  eventType: 'start' | 'end';
  timestamp: Date;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string | null;
  spanType: string | null;
  isEvent: boolean | null;
  endedAt: Date | null;
  timeToFirstChunkMs: number | null;
  externalParentSpanId: string | null;
  resumedFromSpanId: string | null;
  model: string | null;
  provider: string | null;
  outcome: string | null;
  stopReason: string | null;
  timeToFirstTokenMs: number | null;
  errorCount: number | null;
  stopReasonContext: Record<string, unknown> | null;
  experimentId: string | null;
  entityType: string | null;
  entityId: string | null;
  entityName: string | null;
  entityVersionId: string | null;
  parentEntityVersionId: string | null;
  rootEntityVersionId: string | null;
  parentEntityType: string | null;
  parentEntityId: string | null;
  parentEntityName: string | null;
  rootEntityType: string | null;
  rootEntityId: string | null;
  rootEntityName: string | null;
  userId: string | null;
  organizationId: string | null;
  resourceId: string | null;
  runId: string | null;
  sessionId: string | null;
  threadId: string | null;
  requestId: string | null;
  environment: string | null;
  source: string | null;
  serviceName: string | null;
  attributes: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  tags: string[] | null;
  scope: Record<string, unknown> | null;
  links: unknown[] | null;
  /** Serialized JSON of the payload, or null when the row does not carry it. */
  input: string | null;
  output: string | null;
  error: string | null;
  requestContext: Record<string, unknown> | null;
  /**
   * Stored previews, on every row: built from the payload where the row carries it, `''` where it
   * does not or there is nothing to preview. NULL only on rows written before previews were stored.
   * See {@link previewOf}.
   */
  inputPreview: string | null;
  outputPreview: string | null;
  errorPreview: string | null;
  /** Whether the row carries a non-null payload in each slot. See {@link RECONSTRUCT_PREVIEWS_SQL}. */
  hasInputPayload: boolean;
  hasOutputPayload: boolean;
  hasErrorPayload: boolean;
}

/** JSON text of a payload value, or null when it is missing. */
function serializePayload(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(value) ?? null;
}

/**
 * The payload JSON and stored preview for one payload slot of an event row. A row that carries the
 * slot gets a preview built from the serialized value actually written, unless the record carries
 * an upstream preview; `''` when there is nothing to preview. A row that does not carry the slot
 * gets no payload and `''`, so a NULL preview only ever means a row written before previews.
 */
function previewOf(
  carried: boolean,
  value: unknown,
  upstream: string | null | undefined,
): { json: string | null; preview: string | null } {
  if (!carried) return { json: null, preview: '' };
  const json = serializePayload(value);
  return { json, preview: buildStoredPreview(upstream, json === null ? null : value, json) };
}

function toValuesTuple(row: SpanEventRow): string {
  return [
    v(row.eventType),
    v(row.timestamp),
    "nextval('span_events_cursor_id_seq')",
    v(row.traceId),
    v(row.spanId),
    v(row.parentSpanId),
    v(row.name),
    v(row.spanType),
    v(row.isEvent),
    v(row.endedAt),
    v(row.timeToFirstChunkMs),
    v(row.externalParentSpanId),
    v(row.resumedFromSpanId),
    v(row.model),
    v(row.provider),
    v(row.outcome),
    v(row.stopReason),
    v(row.timeToFirstTokenMs),
    v(row.errorCount),
    jsonV(row.stopReasonContext),
    v(row.experimentId),
    v(row.entityType),
    v(row.entityId),
    v(row.entityName),
    v(row.entityVersionId),
    v(row.parentEntityVersionId),
    v(row.rootEntityVersionId),
    v(row.parentEntityType),
    v(row.parentEntityId),
    v(row.parentEntityName),
    v(row.rootEntityType),
    v(row.rootEntityId),
    v(row.rootEntityName),
    v(row.userId),
    v(row.organizationId),
    v(row.resourceId),
    v(row.runId),
    v(row.sessionId),
    v(row.threadId),
    v(row.requestId),
    v(row.environment),
    v(row.source),
    v(row.serviceName),
    payloadJsonV(row.attributes),
    jsonV(row.metadata),
    jsonV(row.tags),
    jsonV(row.scope),
    jsonV(row.links),
    row.input === null ? payloadJsonV(null) : v(row.input),
    row.output === null ? payloadJsonV(null) : v(row.output),
    row.error === null ? 'NULL' : v(row.error),
    payloadJsonV(row.requestContext),
    v(row.inputPreview),
    v(row.outputPreview),
    v(row.errorPreview),
    v(row.hasInputPayload),
    v(row.hasOutputPayload),
    v(row.hasErrorPayload),
  ].join(', ');
}

async function insertSpanEvents(db: DuckDBConnection, rows: SpanEventRow[]): Promise<void> {
  if (rows.length === 0) return;
  const tuples = rows.map(row => `(${toValuesTuple(row)})`).join(',\n');
  await db.execute(`INSERT INTO span_events (${COLUMNS_SQL}) VALUES ${tuples}`);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Columns copied as supplied onto both event rows (NULL when unset). Previews
 * stay out: the start row derives them from the payload it keeps.
 */
function copiedSpanColumns(s: CreateSpanArgs['span']) {
  return {
    timeToFirstChunkMs: s.timeToFirstChunkMs ?? null,
    externalParentSpanId: s.externalParentSpanId ?? null,
    resumedFromSpanId: s.resumedFromSpanId ?? null,
    model: s.model ?? null,
    provider: s.provider ?? null,
    outcome: s.outcome ?? null,
    stopReason: s.stopReason ?? null,
    timeToFirstTokenMs: s.timeToFirstTokenMs ?? null,
    errorCount: s.errorCount ?? null,
    stopReasonContext: s.stopReasonContext ?? null,
  };
}

function createStartSpanRow(s: CreateSpanArgs['span']): SpanEventRow {
  // An ended non-event record also gets an 'end' row carrying the full payload,
  // and reconstruction takes the latest non-null value per column, so the start
  // row does not need its own copy of the large payload columns.
  const payloadOnEndRow = !!s.endedAt && !s.isEvent;
  const input = previewOf(!payloadOnEndRow, s.input, s.inputPreview);
  return {
    eventType: 'start',
    timestamp: s.startedAt,
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId ?? null,
    name: s.name,
    spanType: s.spanType,
    isEvent: s.isEvent,
    // Event spans are point-in-time: they end at the instant they start.
    endedAt: s.isEvent ? s.startedAt : null,
    ...copiedSpanColumns(s),
    experimentId: s.experimentId ?? null,
    entityType: s.entityType ?? null,
    entityId: s.entityId ?? null,
    entityName: s.entityName ?? null,
    entityVersionId: s.entityVersionId ?? null,
    parentEntityVersionId: s.parentEntityVersionId ?? null,
    rootEntityVersionId: s.rootEntityVersionId ?? null,
    parentEntityType: s.parentEntityType ?? null,
    parentEntityId: s.parentEntityId ?? null,
    parentEntityName: s.parentEntityName ?? null,
    rootEntityType: s.rootEntityType ?? null,
    rootEntityId: s.rootEntityId ?? null,
    rootEntityName: s.rootEntityName ?? null,
    userId: s.userId ?? null,
    organizationId: s.organizationId ?? null,
    resourceId: s.resourceId ?? null,
    runId: s.runId ?? null,
    sessionId: s.sessionId ?? null,
    threadId: s.threadId ?? null,
    requestId: s.requestId ?? null,
    environment: s.environment ?? null,
    source: s.source ?? null,
    serviceName: s.serviceName ?? null,
    attributes: payloadOnEndRow ? null : ((s.attributes as Record<string, unknown>) ?? null),
    metadata: payloadOnEndRow ? null : ((s.metadata as Record<string, unknown>) ?? null),
    tags: s.tags == null ? null : normalizeTags(s.tags),
    scope: (s.scope as Record<string, unknown>) ?? null,
    links: null,
    input: input.json,
    output: null,
    error: null,
    requestContext: payloadOnEndRow ? null : ((s.requestContext as Record<string, unknown>) ?? null),
    inputPreview: input.preview,
    outputPreview: '',
    errorPreview: '',
    hasInputPayload: input.json !== null,
    hasOutputPayload: false,
    hasErrorPayload: false,
  };
}

function createEndSpanRow(s: CreateSpanArgs['span']): SpanEventRow {
  const input = previewOf(true, s.input, s.inputPreview);
  const output = previewOf(true, s.output, s.outputPreview);
  const error = previewOf(true, s.error, s.errorPreview);
  return {
    eventType: 'end',
    timestamp: s.endedAt!,
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId ?? null,
    name: s.name,
    spanType: s.spanType,
    isEvent: s.isEvent,
    endedAt: s.endedAt ?? null,
    ...copiedSpanColumns(s),
    experimentId: s.experimentId ?? null,
    entityType: s.entityType ?? null,
    entityId: s.entityId ?? null,
    entityName: s.entityName ?? null,
    entityVersionId: s.entityVersionId ?? null,
    parentEntityVersionId: s.parentEntityVersionId ?? null,
    rootEntityVersionId: s.rootEntityVersionId ?? null,
    parentEntityType: s.parentEntityType ?? null,
    parentEntityId: s.parentEntityId ?? null,
    parentEntityName: s.parentEntityName ?? null,
    rootEntityType: s.rootEntityType ?? null,
    rootEntityId: s.rootEntityId ?? null,
    rootEntityName: s.rootEntityName ?? null,
    userId: s.userId ?? null,
    organizationId: s.organizationId ?? null,
    resourceId: s.resourceId ?? null,
    runId: s.runId ?? null,
    sessionId: s.sessionId ?? null,
    threadId: s.threadId ?? null,
    requestId: s.requestId ?? null,
    environment: s.environment ?? null,
    source: s.source ?? null,
    serviceName: s.serviceName ?? null,
    attributes: (s.attributes as Record<string, unknown>) ?? null,
    metadata: (s.metadata as Record<string, unknown>) ?? null,
    tags: s.tags == null ? null : normalizeTags(s.tags),
    scope: (s.scope as Record<string, unknown>) ?? null,
    links: s.links ?? null,
    input: input.json,
    output: output.json,
    error: error.json,
    requestContext: (s.requestContext as Record<string, unknown>) ?? null,
    inputPreview: input.preview,
    outputPreview: output.preview,
    errorPreview: error.preview,
    hasInputPayload: input.json !== null,
    hasOutputPayload: output.json !== null,
    hasErrorPayload: error.json !== null,
  };
}

/** Insert a 'start' event for a new span. */
export async function createSpan(db: DuckDBConnection, args: CreateSpanArgs): Promise<void> {
  const rows = [createStartSpanRow(args.span)];
  if (args.span.endedAt && !args.span.isEvent) {
    rows.push(createEndSpanRow(args.span));
  }
  await insertSpanEvents(db, rows);
}

/** Insert 'start' events for multiple spans in a single statement. */
export async function batchCreateSpans(db: DuckDBConnection, args: BatchCreateSpansArgs): Promise<void> {
  if (args.records.length === 0) return;
  const rows = args.records.flatMap(record => {
    const events = [createStartSpanRow(record)];
    if (record.endedAt && !record.isEvent) {
      events.push(createEndSpanRow(record));
    }
    return events;
  });
  await insertSpanEvents(db, rows);
}

/**
 * Delete all span events for the given trace IDs, cascading to trace-linked
 * signal events (metrics, logs, scores, feedback). Signal rows with a NULL
 * traceId are never affected. When the optional tenant scope
 * (`organizationId` / `resourceId`) is set, every DELETE additionally
 * requires the row's tenant columns to match.
 */
export async function batchDeleteTraces(db: DuckDBConnection, args: BatchDeleteTracesArgs): Promise<void> {
  if (args.traceIds.length === 0) return;
  const placeholders = args.traceIds.map(() => '?').join(', ');

  const params: unknown[] = [...args.traceIds];
  let scopeCondition = '';
  if (args.organizationId !== undefined) {
    scopeCondition += ` AND organizationId = ?`;
    params.push(args.organizationId);
  }
  if (args.resourceId !== undefined) {
    scopeCondition += ` AND resourceId = ?`;
    params.push(args.resourceId);
  }

  const tables = ['span_events', 'metric_events', 'log_events', 'score_events', 'feedback_events'];
  await db.executeTransaction(
    tables.map(table => ({
      sql: `DELETE FROM ${table} WHERE traceId IN (${placeholders})${scopeCondition}`,
      params,
    })),
  );
}

// ============================================================================
// Read / Reconstruction
// ============================================================================

/** Reconstruct a single span from its event history. */
export async function getSpan(db: DuckDBConnection, args: GetSpanArgs): Promise<GetSpanResponse | null> {
  const rows = await db.query(`${SPAN_RECONSTRUCT_SELECT} WHERE traceId = ? AND spanId = ? GROUP BY traceId, spanId`, [
    args.traceId,
    args.spanId,
  ]);
  if (rows.length === 0) return null;
  return { span: rowToSpanRecord(rows[0]!) };
}

/** Reconstruct the root span (no parent) for a trace. */
export async function getRootSpan(db: DuckDBConnection, args: GetRootSpanArgs): Promise<GetRootSpanResponse | null> {
  const rows = await db.query(
    `${SPAN_RECONSTRUCT_SELECT} WHERE traceId = ? GROUP BY traceId, spanId HAVING arg_max(parentSpanId, timestamp) IS NULL LIMIT 1`,
    [args.traceId],
  );
  if (rows.length === 0) return null;
  return { span: rowToSpanRecord(rows[0]!) };
}

/** Reconstruct all spans belonging to a trace. */
export async function getTrace(db: DuckDBConnection, args: GetTraceArgs): Promise<GetTraceResponse | null> {
  const rows = await db.query(`${SPAN_RECONSTRUCT_SELECT} WHERE traceId = ? GROUP BY traceId, spanId`, [args.traceId]);
  if (rows.length === 0) return null;
  return {
    traceId: args.traceId,
    spans: rows.map(row => rowToSpanRecord(row as Record<string, unknown>)),
  };
}

/** Reconstruct lightweight spans belonging to a trace (timeline fields only). */
export async function getTraceLight(db: DuckDBConnection, args: GetTraceArgs): Promise<GetTraceLightResponse | null> {
  const rows = await db.query(`${SPAN_RECONSTRUCT_SELECT_LIGHT} WHERE traceId = ? GROUP BY traceId, spanId`, [
    args.traceId,
  ]);
  if (rows.length === 0) return null;
  return {
    traceId: args.traceId,
    spans: rows.map(row => rowToLightSpanRecord(row as Record<string, unknown>)),
  };
}

/**
 * List root spans (traces) with filtering, ordering, and pagination.
 *
 * Instead of reconstructing every span in the table and then filtering, we:
 *   1. Pick candidate root `(traceId, spanId)` tuples from raw `span_events`
 *      by looking only at rows where `eventType = 'start'` and
 *      `parentSpanId IS NULL`. All scalar filters (entity*, *Id, service,
 *      environment, startedAt range, ...) run here, against raw columns.
 *   2. Fully reconstruct spans only for that narrowed set, then apply
 *      post-aggregation filters (status/tags/metadata/scope/endedAt/
 *      hasChildError).
 *
 * When there are no post-aggregation filters, ordering + pagination happen
 * inside the prefilter CTE so reconstruction runs on at most `perPage` rows.
 */
async function listTraceRows<TSpan>(
  db: DuckDBConnection,
  args: ListTracesArgs,
  reconstructSelect: string,
  mapRow: (row: Record<string, unknown>) => TSpan,
  toSpans: (spans: TSpan[]) => unknown[],
): Promise<{ pagination: ListTracesResponse['pagination']; spans: unknown[] }> {
  const filters = args.filters ?? {};
  const page = Number(args.pagination?.page ?? 0);
  const perPage = Number(args.pagination?.perPage ?? 10);
  const orderBy = { field: args.orderBy?.field ?? 'startedAt', direction: args.orderBy?.direction ?? 'DESC' } as const;
  const { prefilter, postAgg, hasChildError } = partitionAnchorFilters(filters as Record<string, unknown>);

  // Stage 1 — cheap prefilter against raw span_events (start-row only).
  const { clause: prefilterClause, params: prefilterParams } = buildWhereClause(prefilter);
  const prefilterParts = [`eventType = 'start'`, `parentSpanId IS NULL`];
  if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
  const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;

  const outerAlias = 'outer_root';

  const orderDir = orderBy.direction.toUpperCase();
  if (orderDir !== 'ASC' && orderDir !== 'DESC') {
    throw new Error(`Invalid sort direction: ${orderBy.direction}`);
  }

  // The fast path orders + paginates on raw `span_events` start rows. That's
  // only safe when the order field's start-row value matches the reconstructed
  // value — otherwise pagination would slice on the wrong column. Anything not
  // in SAFE_PREFILTER_ORDER_FIELDS forces the slow path.
  const canOrderInPrefilter = SAFE_PREFILTER_ORDER_FIELDS.has(orderBy.field);
  const hasPostAggFilters = Object.keys(postAgg).length > 0 || hasChildError !== undefined || !canOrderInPrefilter;

  if (!hasPostAggFilters) {
    // Fast path: order + paginate in the prefilter, reconstruct only the page.
    // Only `startedAt` reaches here (per SAFE_PREFILTER_ORDER_FIELDS), and on
    // start rows it lives in the `timestamp` column. A span can have more than
    // one start row (the end event is also written as a create, with a
    // payload-free start row), so group first.
    const prefilterOrderBy = `ORDER BY anchorStartedAt ${orderDir}, traceId, spanId`;
    const offset = page * perPage;

    const countSql = `
      SELECT COUNT(DISTINCT (traceId, spanId)) as total
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    `;
    const countResult = await db.query<{ total: number }>(countSql, prefilterParams);
    const total = Number(countResult[0]?.total ?? 0);

    // An empty page_roots makes the reconstruction time bound NULL, which
    // disables filter pushdown and scans all of span_events. Skip it.
    if (total === 0 || offset >= total) {
      return { pagination: { total, page, perPage, hasMore: false }, spans: [] };
    }

    const anchorSql = `
      WITH page_roots AS (
        SELECT traceId, spanId, min(timestamp) AS anchorStartedAt
        FROM span_events AS ${outerAlias}
        ${prefilterWhere}
        GROUP BY traceId, spanId
        ${prefilterOrderBy}
        LIMIT ? OFFSET ?
      )
    `;
    const rows = await reconstructAnchoredPage(
      db,
      anchorSql,
      'page_roots',
      [...prefilterParams, perPage, offset],
      reconstructSelect,
      `${buildOrderByClause(orderBy)}, traceId, spanId`,
    );
    const spans = rows.map(row => mapRow(row));

    return {
      pagination: { total, page, perPage, hasMore: (page + 1) * perPage < total },
      spans: toSpans(spans),
    };
  }

  // Slow path: reconstruct only the columns post-agg filters/ordering can
  // reference, paginate on that, then fully reconstruct just the page rows.
  const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
  const postAggParts: string[] = [];
  if (postAggClause) postAggParts.push(postAggClause.replace(/^WHERE\s+/i, ''));
  const childErrorClause = buildHasChildErrorClause(hasChildError, 'root_spans');
  if (childErrorClause) postAggParts.push(childErrorClause);
  const postAggWhere = postAggParts.length > 0 ? `WHERE ${postAggParts.join(' AND ')}` : '';

  const cteSql = `
    WITH candidate_roots AS (
      SELECT traceId, spanId
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    ),
    root_spans AS (
      ${buildPostAggReconstructSelect(postAgg, orderBy.field)}
      WHERE (traceId, spanId) IN (SELECT traceId, spanId FROM candidate_roots)
      GROUP BY traceId, spanId
    )
  `;

  const orderByClause = buildOrderByClause(orderBy);
  const { clause: paginationClause, params: paginationParams } = buildPaginationClause({ page, perPage });

  const countSql = `
    ${cteSql}
    SELECT COUNT(*) as total FROM root_spans ${postAggWhere}
  `;
  const countResult = await db.query<{ total: number }>(countSql, [...prefilterParams, ...postAggParams]);
  const total = Number(countResult[0]?.total ?? 0);

  if (total === 0 || page * perPage >= total) {
    return { pagination: { total, page, perPage, hasMore: false }, spans: [] };
  }

  const anchorSql = `
    ${cteSql},
    page_roots AS (
      SELECT traceId, spanId, startedAt AS anchorStartedAt
      FROM root_spans ${postAggWhere} ${orderByClause} ${paginationClause}
    )
  `;
  const rows = await reconstructAnchoredPage(
    db,
    anchorSql,
    'page_roots',
    [...prefilterParams, ...postAggParams, ...paginationParams],
    reconstructSelect,
    orderByClause,
  );
  const spans = rows.map(row => mapRow(row));

  return {
    pagination: { total, page, perPage, hasMore: (page + 1) * perPage < total },
    spans: toSpans(spans),
  };
}

export async function listTraces(db: DuckDBConnection, args: ListTracesArgs): Promise<ListTracesResponse> {
  const { mode, filters, pagination, orderBy, after, limit } = listTracesArgsSchema.parse(args);
  const filterRecord = (filters ?? {}) as Record<string, unknown>;

  if (mode === 'delta') {
    assertDeltaPollingEnabled();

    const streamHeadCursor = await getTraceStreamHeadCursor(db);
    if (after === undefined) {
      return {
        spans: [],
        delta: { limit, hasMore: false },
        deltaCursor: streamHeadCursor,
      };
    }

    const afterCursorId = validateCursorId(after);
    const { prefilter, postAgg, hasChildError } = partitionAnchorFilters(filterRecord);
    const { clause: prefilterClause, params: prefilterParams } = buildWhereClause(prefilter);
    const prefilterParts = [
      `eventType = 'start'`,
      `parentSpanId IS NULL`,
      `cursorId IS NOT NULL`,
      `cursorId > CAST(? AS BIGINT)`,
    ];
    if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
    const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;

    const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
    const postAggParts: string[] = [];
    if (postAggClause) postAggParts.push(postAggClause.replace(/^WHERE\s+/i, ''));
    const childErrorClause = buildHasChildErrorClause(hasChildError, 'root_spans');
    if (childErrorClause) postAggParts.push(childErrorClause);
    const postAggWhere = postAggParts.length > 0 ? `WHERE ${postAggParts.join(' AND ')}` : '';

    const outerAlias = 'outer_root';

    // Precompute the reconstruct scan bound from the candidate start rows.
    // Null bound means no new anchors since the cursor — nothing to fetch.
    const boundResult = await db.query<{ minTs: Date | null }>(
      `SELECT min(timestamp) as minTs FROM span_events AS ${outerAlias} ${prefilterWhere}`,
      [afterCursorId, ...prefilterParams],
    );
    const minTs = boundResult[0]?.minTs ?? null;
    if (minTs === null) {
      return {
        spans: [],
        delta: { limit, hasMore: false },
        deltaCursor: streamHeadCursor,
      };
    }

    const dataSql = `
      WITH candidate_roots AS (
        SELECT traceId, spanId, max(cursorId) AS cursorId
        FROM span_events AS ${outerAlias}
        ${prefilterWhere}
        GROUP BY traceId, spanId
      ),
      root_spans AS (
        SELECT reconstructed.*, candidate_roots.cursorId AS anchorCursorId
        FROM (
          ${reconstructForAnchorsWithBoundParam(SPAN_RECONSTRUCT_SELECT, 'candidate_roots')}
        ) AS reconstructed
        INNER JOIN candidate_roots USING (traceId, spanId)
      )
      SELECT * FROM root_spans ${postAggWhere} ORDER BY anchorCursorId ASC LIMIT ?
    `;
    const rows = await db.query<Record<string, unknown>>(dataSql, [
      afterCursorId,
      ...prefilterParams,
      minTs,
      ...postAggParams,
      limit + 1,
    ]);
    const visibleRows = rows.slice(0, limit).map(row => ({
      cursorId: row.anchorCursorId,
      span: rowToSpanRecord(row),
    }));

    return {
      spans: toTraceSpans(visibleRows.map(row => row.span)),
      delta: { limit, hasMore: rows.length > limit },
      deltaCursor:
        visibleRows.length > 0 ? encodeDeltaCursor(visibleRows[visibleRows.length - 1]?.cursorId) : streamHeadCursor,
    };
  }

  const currentDeltaCursor = deltaPollingFeatureEnabled() ? await getTraceDeltaCursor(db, filters) : undefined;

  const { pagination: resultPagination, spans } = await listTraceRows(
    db,
    { filters, pagination, orderBy },
    SPAN_RECONSTRUCT_SELECT,
    rowToSpanRecord,
    toTraceSpans,
  );

  return {
    pagination: resultPagination,
    spans: spans as ListTracesResponse['spans'],
    ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
  };
}

export async function listTracesLight(db: DuckDBConnection, args: ListTracesArgs): Promise<ListTracesLightResponse> {
  const { filters, pagination, orderBy } = listTracesArgsSchema.parse(args);

  const currentDeltaCursor = deltaPollingFeatureEnabled() ? await getTraceDeltaCursor(db, filters) : undefined;

  const { pagination: resultPagination, spans: rows } = await listTraceRows(
    db,
    { filters, pagination, orderBy },
    SPAN_RECONSTRUCT_SELECT_LIGHT_LIST,
    row => row,
    rows => rows,
  );
  const pageRows = rows as Record<string, unknown>[];
  await fillMissingReconstructedPreviews(db, pageRows);

  return {
    pagination: resultPagination,
    spans: pageRows.map(rowToLightSpanRecordWithPreview),
    ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
  };
}

// ============================================================================
// listBranches / getSpans
// ============================================================================

const BRANCH_SPAN_TYPE_PLACEHOLDERS = BRANCH_SPAN_TYPES.map(() => '?').join(', ');

/**
 * Reconstruct multiple spans by spanId within a single trace. Single round-trip
 * fetch used by the optimized {@link import('@mastra/core/storage').getBranch}
 * path: getStructure walks the skeleton to identify branch spanIds, then this
 * pulls full data for only those spans instead of the whole trace.
 */
export async function getSpans(db: DuckDBConnection, args: GetSpansArgs): Promise<GetSpansResponse> {
  if (args.spanIds.length === 0) {
    return { traceId: args.traceId, spans: [] };
  }

  const placeholders = args.spanIds.map(() => '?').join(', ');
  const rows = await db.query(
    `${SPAN_RECONSTRUCT_SELECT}
     WHERE traceId = ? AND spanId IN (${placeholders})
     GROUP BY traceId, spanId`,
    [args.traceId, ...args.spanIds],
  );

  return {
    traceId: args.traceId,
    spans: rows.map(row => rowToSpanRecord(row as Record<string, unknown>)),
  };
}

/**
 * List branch anchor spans (named-entity invocations) across all traces with
 * filtering, ordering, and pagination.
 *
 * Same two-stage strategy as `listTraces`:
 *   1. Pick candidate anchor `(traceId, spanId)` tuples from raw `span_events`
 *      by looking only at `eventType = 'start'` rows whose `spanType` is in
 *      {@link BRANCH_SPAN_TYPES}. Scalar filters (entity*, *Id, environment,
 *      serviceName, startedAt range, ...) run here, against raw columns. This
 *      avoids paying reconstruction cost for the high-volume sub-operation
 *      events (MODEL_STEP, MODEL_CHUNK, ...) that are never anchors.
 *   2. Reconstruct full span data only for that narrowed set, then apply
 *      post-aggregation filters (status / metadata / tags / endedAt range).
 *
 * When there are no post-aggregation filters, ordering + pagination happen
 * inside the prefilter so reconstruction runs on at most `perPage` rows.
 */
export async function listBranches(db: DuckDBConnection, args: ListBranchesArgs): Promise<ListBranchesResponse> {
  const { mode, filters, pagination, orderBy, after, limit } = listBranchesArgsSchema.parse(args);
  const filterRecord = (filters ?? {}) as Record<string, unknown>;
  const page = Number(pagination.page);
  const perPage = Number(pagination.perPage);

  // Caller-supplied spanType narrows further; if it's not a branch type, the
  // intersection with BRANCH_SPAN_TYPES is empty and we short-circuit (instead
  // of silently widening to all branches or leaking the non-branch type
  // through).
  const userSpanType = filterRecord.spanType;
  if (typeof userSpanType === 'string' && !(BRANCH_SPAN_TYPES as readonly string[]).includes(userSpanType)) {
    const currentDeltaCursor = deltaPollingFeatureEnabled() ? await getBranchDeltaCursor(db, filters) : undefined;
    if (mode === 'delta') {
      assertDeltaPollingEnabled();
      return {
        branches: [],
        delta: { limit, hasMore: false },
        deltaCursor: currentDeltaCursor,
      };
    }

    return {
      pagination: { total: 0, page, perPage, hasMore: false },
      branches: [],
      ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
    };
  }

  if (mode === 'delta') {
    assertDeltaPollingEnabled();

    const streamHeadCursor = await getBranchStreamHeadCursor(
      db,
      typeof userSpanType === 'string' ? userSpanType : null,
    );
    if (after === undefined) {
      return {
        branches: [],
        delta: { limit, hasMore: false },
        deltaCursor: streamHeadCursor,
      };
    }

    const afterCursorId = validateCursorId(after);
    const { spanType: _spanType, ...rest } = filterRecord;
    const { prefilter, postAgg, hasChildError: _hasChildError } = partitionAnchorFilters(rest);
    const { clause: prefilterClause, params: prefilterFilterParams } = buildWhereClause(prefilter);
    const prefilterParts = [`eventType = 'start'`, `cursorId IS NOT NULL`, `cursorId > CAST(? AS BIGINT)`];
    let spanTypeParams: unknown[];
    if (typeof userSpanType === 'string') {
      prefilterParts.push(`spanType = ?`);
      spanTypeParams = [userSpanType];
    } else {
      prefilterParts.push(`spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS})`);
      spanTypeParams = [...BRANCH_SPAN_TYPES];
    }
    if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
    const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;
    const prefilterParams = [afterCursorId, ...spanTypeParams, ...prefilterFilterParams];

    const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
    const postAggWhere = postAggClause ? postAggClause : '';

    const outerAlias = 'outer_anchor';

    // Precompute the reconstruct scan bound from the candidate start rows.
    // Null bound means no new anchors since the cursor — nothing to fetch.
    const boundResult = await db.query<{ minTs: Date | null }>(
      `SELECT min(timestamp) as minTs FROM span_events AS ${outerAlias} ${prefilterWhere}`,
      prefilterParams,
    );
    const minTs = boundResult[0]?.minTs ?? null;
    if (minTs === null) {
      return {
        branches: [],
        delta: { limit, hasMore: false },
        deltaCursor: streamHeadCursor,
      };
    }

    const dataSql = `
      WITH candidate_anchors AS (
        SELECT traceId, spanId, max(cursorId) AS cursorId
        FROM span_events AS ${outerAlias}
        ${prefilterWhere}
        GROUP BY traceId, spanId
      ),
      branch_anchors AS (
        SELECT reconstructed.*, candidate_anchors.cursorId AS anchorCursorId
        FROM (
          ${reconstructForAnchorsWithBoundParam(SPAN_RECONSTRUCT_SELECT, 'candidate_anchors')}
        ) AS reconstructed
        INNER JOIN candidate_anchors USING (traceId, spanId)
      )
      SELECT * FROM branch_anchors ${postAggWhere} ORDER BY anchorCursorId ASC LIMIT ?
    `;
    const rows = await db.query<Record<string, unknown>>(dataSql, [
      ...prefilterParams,
      minTs,
      ...postAggParams,
      limit + 1,
    ]);
    const visibleRows = rows.slice(0, limit).map(row => ({
      cursorId: row.anchorCursorId,
      branch: rowToSpanRecord(row),
    }));

    return {
      branches: toTraceSpans(visibleRows.map(row => row.branch)),
      delta: { limit, hasMore: rows.length > limit },
      deltaCursor:
        visibleRows.length > 0 ? encodeDeltaCursor(visibleRows[visibleRows.length - 1]?.cursorId) : streamHeadCursor,
    };
  }

  // `spanType` is consumed inline below (not via PREFILTER_KEYS) so we always
  // emit the IN-list / equality form regardless of the caller's input.
  const { spanType: _spanType, ...rest } = filterRecord;
  const { prefilter, postAgg, hasChildError: _hasChildError } = partitionAnchorFilters(rest);

  // Stage 1 — cheap prefilter against raw span_events (start-row only).
  //
  // Unlike the ClickHouse path which reads from an MV-filtered table, DuckDB
  // queries raw span_events directly, so this guard is what enforces
  // "listBranches only returns branches" here.
  const { clause: prefilterClause, params: prefilterFilterParams } = buildWhereClause(prefilter);
  const prefilterParts = [`eventType = 'start'`];
  let spanTypeParams: unknown[];
  if (typeof userSpanType === 'string') {
    prefilterParts.push(`spanType = ?`);
    spanTypeParams = [userSpanType];
  } else {
    prefilterParts.push(`spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS})`);
    spanTypeParams = [...BRANCH_SPAN_TYPES];
  }
  if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
  const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;
  const prefilterParams = [...spanTypeParams, ...prefilterFilterParams];

  const outerAlias = 'outer_anchor';

  const orderDir = orderBy.direction.toUpperCase();
  if (orderDir !== 'ASC' && orderDir !== 'DESC') {
    throw new Error(`Invalid sort direction: ${orderBy.direction}`);
  }
  const currentDeltaCursor = deltaPollingFeatureEnabled() ? await getBranchDeltaCursor(db, filters) : undefined;

  // Same allowlist gate as listTraces — see SAFE_PREFILTER_ORDER_FIELDS.
  const canOrderInPrefilter = SAFE_PREFILTER_ORDER_FIELDS.has(orderBy.field);
  const hasPostAggFilters = Object.keys(postAgg).length > 0 || !canOrderInPrefilter;

  if (!hasPostAggFilters) {
    // Fast path: order + paginate in the prefilter, reconstruct only the page.
    // Only `startedAt` reaches here (per SAFE_PREFILTER_ORDER_FIELDS), and on
    // start rows it lives in the `timestamp` column. A span can have more than
    // one start row (the end event is also written as a create, with a
    // payload-free start row), so group first.
    const prefilterOrderBy = `ORDER BY anchorStartedAt ${orderDir}, traceId, spanId`;
    const offset = page * perPage;

    const countSql = `
      SELECT COUNT(DISTINCT (traceId, spanId)) as total
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    `;
    const countResult = await db.query<{ total: number }>(countSql, prefilterParams);
    const total = Number(countResult[0]?.total ?? 0);

    if (total === 0 || page * perPage >= total) {
      return {
        pagination: { total, page, perPage, hasMore: false },
        branches: [],
        ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
      };
    }

    const anchorSql = `
      WITH page_anchors AS (
        SELECT traceId, spanId, min(timestamp) AS anchorStartedAt
        FROM span_events AS ${outerAlias}
        ${prefilterWhere}
        GROUP BY traceId, spanId
        ${prefilterOrderBy}
        LIMIT ? OFFSET ?
      )
    `;
    const rows = await reconstructAnchoredPage(
      db,
      anchorSql,
      'page_anchors',
      [...prefilterParams, perPage, offset],
      SPAN_RECONSTRUCT_SELECT,
      `${buildOrderByClause(orderBy)}, traceId, spanId`,
    );
    const spans = rows.map(row => rowToSpanRecord(row));

    return {
      pagination: { total, page, perPage, hasMore: (page + 1) * perPage < total },
      branches: toTraceSpans(spans),
      ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
    };
  }

  // Slow path: reconstruct only the columns post-agg filters/ordering can
  // reference, paginate on that, then fully reconstruct just the page rows.
  const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
  const postAggWhere = postAggClause ? postAggClause : '';
  const orderByClause = buildOrderByClause(orderBy);
  const { clause: paginationClause, params: paginationParams } = buildPaginationClause({ page, perPage });

  const cteSql = `
    WITH candidate_anchors AS (
      SELECT traceId, spanId
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    ),
    branch_anchors AS (
      ${buildPostAggReconstructSelect(postAgg, orderBy.field)}
      WHERE (traceId, spanId) IN (SELECT traceId, spanId FROM candidate_anchors)
      GROUP BY traceId, spanId
    )
  `;

  const countSql = `
    ${cteSql}
    SELECT COUNT(*) as total FROM branch_anchors ${postAggWhere}
  `;
  const countResult = await db.query<{ total: number }>(countSql, [...prefilterParams, ...postAggParams]);
  const total = Number(countResult[0]?.total ?? 0);

  if (total === 0 || page * perPage >= total) {
    return {
      pagination: { total, page, perPage, hasMore: false },
      branches: [],
      ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
    };
  }

  const anchorSql = `
    ${cteSql},
    page_anchors AS (
      SELECT traceId, spanId, startedAt AS anchorStartedAt
      FROM branch_anchors ${postAggWhere} ${orderByClause} ${paginationClause}
    )
  `;
  const rows = await reconstructAnchoredPage(
    db,
    anchorSql,
    'page_anchors',
    [...prefilterParams, ...postAggParams, ...paginationParams],
    SPAN_RECONSTRUCT_SELECT,
    orderByClause,
  );
  const spans = rows.map(row => rowToSpanRecord(row));

  return {
    pagination: { total, page, perPage, hasMore: (page + 1) * perPage < total },
    branches: toTraceSpans(spans),
    ...(deltaPollingFeatureEnabled() ? { deltaCursor: currentDeltaCursor } : {}),
  };
}

async function getTraceDeltaCursor(db: DuckDBConnection, filters: ListTracesArgs['filters']): Promise<string> {
  const { prefilter, postAgg, hasChildError } = partitionAnchorFilters((filters ?? {}) as Record<string, unknown>);
  const { clause: prefilterClause, params: prefilterParams } = buildWhereClause(prefilter);
  const prefilterParts = [`eventType = 'start'`, `parentSpanId IS NULL`, `cursorId IS NOT NULL`];
  if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
  const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;
  const outerAlias = 'outer_root';

  const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
  const postAggParts: string[] = [];
  if (postAggClause) postAggParts.push(postAggClause.replace(/^WHERE\s+/i, ''));
  const childErrorClause = buildHasChildErrorClause(hasChildError, 'root_spans');
  if (childErrorClause) postAggParts.push(childErrorClause);
  const postAggWhere = postAggParts.length > 0 ? `WHERE ${postAggParts.join(' AND ')}` : '';

  if (postAggWhere === '') {
    const rows = await db.query<Record<string, unknown>>(
      `SELECT max(cursorId) AS cursorId FROM span_events AS ${outerAlias} ${prefilterWhere}`,
      prefilterParams,
    );
    const cursorId = rows[0]?.cursorId;
    if (cursorId !== null && cursorId !== undefined) {
      return encodeDeltaCursor(cursorId);
    }

    const streamRows = await db.query<Record<string, unknown>>(
      `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND parentSpanId IS NULL AND cursorId IS NOT NULL`,
    );
    return encodeDeltaCursor(streamRows[0]?.cursorId);
  }

  const cteSql = `
    WITH candidate_roots AS (
      SELECT traceId, spanId, cursorId
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    ),
    root_spans AS (
      SELECT reconstructed.*, candidate_roots.cursorId AS anchorCursorId
      FROM (
        ${SPAN_RECONSTRUCT_SELECT}
        WHERE (traceId, spanId) IN (SELECT traceId, spanId FROM candidate_roots)
        GROUP BY traceId, spanId
      ) AS reconstructed
      INNER JOIN candidate_roots USING (traceId, spanId)
    )
  `;
  const rows = await db.query<Record<string, unknown>>(
    `${cteSql} SELECT max(anchorCursorId) AS cursorId FROM root_spans ${postAggWhere}`,
    [...prefilterParams, ...postAggParams],
  );
  const cursorId = rows[0]?.cursorId;
  if (cursorId !== null && cursorId !== undefined) {
    return encodeDeltaCursor(cursorId);
  }

  const streamRows = await db.query<Record<string, unknown>>(
    `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND parentSpanId IS NULL AND cursorId IS NOT NULL`,
  );
  return encodeDeltaCursor(streamRows[0]?.cursorId);
}

async function getTraceStreamHeadCursor(db: DuckDBConnection): Promise<string> {
  const streamRows = await db.query<Record<string, unknown>>(
    `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND parentSpanId IS NULL AND cursorId IS NOT NULL`,
  );
  return encodeDeltaCursor(streamRows[0]?.cursorId);
}

async function getBranchDeltaCursor(db: DuckDBConnection, filters: ListBranchesArgs['filters']): Promise<string> {
  const filterRecord = (filters ?? {}) as Record<string, unknown>;
  const userSpanType = filterRecord.spanType;

  const { spanType: _spanType, ...rest } = filterRecord;
  const { prefilter, postAgg } = partitionAnchorFilters(rest);
  const { clause: prefilterClause, params: prefilterFilterParams } = buildWhereClause(prefilter);
  const prefilterParts = [`eventType = 'start'`, `cursorId IS NOT NULL`];
  let spanTypeParams: unknown[];
  if (typeof userSpanType === 'string') {
    prefilterParts.push(`spanType = ?`);
    spanTypeParams = [userSpanType];
  } else {
    prefilterParts.push(`spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS})`);
    spanTypeParams = [...BRANCH_SPAN_TYPES];
  }
  if (prefilterClause) prefilterParts.push(prefilterClause.replace(/^WHERE\s+/i, ''));
  const prefilterWhere = `WHERE ${prefilterParts.join(' AND ')}`;
  const prefilterParams = [...spanTypeParams, ...prefilterFilterParams];
  const outerAlias = 'outer_anchor';

  const { clause: postAggClause, params: postAggParams } = buildWhereClause(postAgg);
  if (!postAggClause) {
    const rows = await db.query<Record<string, unknown>>(
      `SELECT max(cursorId) AS cursorId FROM span_events AS ${outerAlias} ${prefilterWhere}`,
      prefilterParams,
    );
    const cursorId = rows[0]?.cursorId;
    if (cursorId !== null && cursorId !== undefined) {
      return encodeDeltaCursor(cursorId);
    }

    const streamRows = await db.query<Record<string, unknown>>(
      `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS}) AND cursorId IS NOT NULL`,
      [...BRANCH_SPAN_TYPES],
    );
    return encodeDeltaCursor(streamRows[0]?.cursorId);
  }

  const cteSql = `
    WITH candidate_anchors AS (
      SELECT traceId, spanId, cursorId
      FROM span_events AS ${outerAlias}
      ${prefilterWhere}
    ),
    branch_anchors AS (
      SELECT reconstructed.*, candidate_anchors.cursorId AS anchorCursorId
      FROM (
        ${buildPostAggReconstructSelect(postAgg, 'startedAt')}
        WHERE (traceId, spanId) IN (SELECT traceId, spanId FROM candidate_anchors)
        GROUP BY traceId, spanId
      ) AS reconstructed
      INNER JOIN candidate_anchors USING (traceId, spanId)
    )
  `;
  const rows = await db.query<Record<string, unknown>>(
    `${cteSql} SELECT max(anchorCursorId) AS cursorId FROM branch_anchors ${postAggClause}`,
    [...prefilterParams, ...postAggParams],
  );
  const cursorId = rows[0]?.cursorId;
  if (cursorId !== null && cursorId !== undefined) {
    return encodeDeltaCursor(cursorId);
  }

  const streamRows = await db.query<Record<string, unknown>>(
    `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS}) AND cursorId IS NOT NULL`,
    [...BRANCH_SPAN_TYPES],
  );
  return encodeDeltaCursor(streamRows[0]?.cursorId);
}

async function getBranchStreamHeadCursor(db: DuckDBConnection, userSpanType: string | null): Promise<string> {
  if (userSpanType) {
    const rows = await db.query<Record<string, unknown>>(
      `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND spanType = ? AND cursorId IS NOT NULL`,
      [userSpanType],
    );
    return encodeDeltaCursor(rows[0]?.cursorId);
  }

  const rows = await db.query<Record<string, unknown>>(
    `SELECT max(cursorId) AS cursorId FROM span_events WHERE eventType = 'start' AND spanType IN (${BRANCH_SPAN_TYPE_PLACEHOLDERS}) AND cursorId IS NOT NULL`,
    [...BRANCH_SPAN_TYPES],
  );
  return encodeDeltaCursor(rows[0]?.cursorId);
}
