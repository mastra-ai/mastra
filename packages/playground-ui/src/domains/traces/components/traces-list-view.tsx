import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  DEFAULT_TRACE_COLUMN_PREFERENCES,
  TRACE_CUSTOM_COLUMN_LABELS,
  buildTraceListColumnKeys,
  buildTraceListColumns,
  formatTraceMetadataValue,
  hasTraceColumn,
} from '../trace-list-columns';
import type { TraceColumnPreferences, TraceCustomColumn, TraceUsageSummary } from '../trace-list-columns';
import { getInputPreview, getSpanDurationMs } from '../utils/span-utils';
import { TraceErrorCell } from './trace-error-cell';
import { DataList, DataListSkeletonRows, TracesDataList, useDataListKeyboard } from '@/ds/components/DataList';
import type { DataListSort } from '@/ds/components/DataList';
import { splitColumns } from '@/ds/components/DataList/shared';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt/Txt';
import { IconFilter2 } from '@/ds/icons/central/IconFilter2';
import { focusRing } from '@/ds/primitives/transitions';
import { formatCompactNumber, formatCost } from '@/lib/cost';
import { cn } from '@/lib/utils';
import { formatDuration } from '@/utils/duration';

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

const ROW_HEIGHT = 36;
const OVERSCAN = 8;
/** Distinct values offered in a custom column's "filter by value" header menu. */
const MAX_FILTER_VALUES = 20;

function customColumnValue(trace: TracesListViewTrace, field: TraceCustomColumn): string | null | undefined {
  return trace[field];
}

function distinctCustomColumnValues(traces: TracesListViewTrace[], field: TraceCustomColumn): string[] {
  const values = new Set<string>();
  for (const trace of traces) {
    const value = trace[field];
    if (typeof value === 'string' && value) values.add(value);
    if (values.size >= MAX_FILTER_VALUES) break;
  }
  return [...values];
}

function sumTokens(usage: TraceUsageSummary | undefined): number | undefined {
  if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return undefined;
  return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

type FailedTrace = TracesListViewTrace & { spanId: string; errorPreview: string };

/** A failed row whose error preview can open the full error from its span. */
function isFailedTrace(trace: TracesListViewTrace): trace is FailedTrace {
  return trace.status === 'error' && !!trace.errorPreview && !!trace.spanId;
}

/** An abbreviated header, spelled out on hover; the sort button already names the column for screen readers. */
function AbbreviatedLabel({ abbreviation, title }: { abbreviation: string; title: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span />}>{abbreviation}</TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
}

/** Columns the list can be ordered by, named like the query `orderBy` fields. */
export type TracesListSortField = 'startedAt' | 'timeToFirstChunkMs' | 'timeToFirstTokenMs';
export type TracesListSort = { field: TracesListSortField; direction: DataListSort };

const DEFAULT_SORTABLE_FIELDS: readonly TracesListSortField[] = ['startedAt'];

/** A failed row whose full error the host can draw in the row's hover card. */
export type TracesListErrorRow = { traceId: string; spanId: string; errorPreview: string };

export type TracesListViewProps = {
  /** The rows the host loaded. While it loads the first page, it renders `TracesListViewSkeleton` instead. */
  traces: TracesListViewTrace[];
  /**
   * Under the rows, inside the scroll area: `TracesListLoadMore` while the host has another page (it asks
   * for it once scrolled into view), `TracesListLoadingMore` while that page loads.
   */
  footer?: ReactNode;
  /**
   * The full error of a failed row, in the hover card of its output cell, mounted only while the card is
   * open (e.g. a host part that loads the span and renders `TraceErrorDetails`). Defaults to the stored preview.
   */
  errorDetails?: (row: TracesListErrorRow) => ReactNode;
  filtersApplied?: boolean;
  /** What the rows hold, named in the empty messages. Defaults to `traces`. */
  resource?: 'traces' | 'spans' | 'threads';
  /** Currently featured/selected trace — its row gets the highlighted background. */
  featuredTraceId?: string | null;
  /**
   * Required in branches mode to disambiguate rows sharing a `traceId`. When set,
   * a row is featured only when both `traceId` and `spanId` match.
   */
  featuredSpanId?: string | null;
  /** Branches mode mixes root traces with subtraces — enables the Trace/Subtrace tooltip on the
   *  level icon in the Name column, which is meaningless when every row is a root. */
  isBranchesMode?: boolean;
  /** Keys (`traceId:spanId`) of rows that just arrived via delta polling. Rows whose key is in
   *  this set get a temporary tint to distinguish them from rows present since the last page-mode
   *  fetch. Auto-expires upstream (in useTraces) after a short window. */
  recentlyAddedKeys?: Set<string>;
  /** Optional and metadata columns selected for this project. */
  columnPreferences?: TraceColumnPreferences;
  /** Token and estimated-cost totals, aggregated across model spans by trace ID. */
  usageByTraceId?: ReadonlyMap<string, TraceUsageSummary>;
  /** Called when a row is clicked. The current selection logic (toggle on same id) is the consumer's call. */
  onTraceClick: (trace: TracesListViewTrace) => void;
  /** Current order of the list; only the header of `sort.field` shows a direction. */
  sort?: TracesListSort;
  /** Headers that become sortable when `onSortChange` is provided. Defaults to Start only. */
  sortableFields?: readonly TracesListSortField[];
  onSortChange?: (sort: TracesListSort) => void;
  /** When provided, custom column headers offer an `is <value>` filter for every value currently listed. */
  onFilterByField?: (field: TraceCustomColumn, value: string) => void;
  /** Storage id for the persisted column order. Use a distinct id per page so each keeps its own order. */
  listId?: string;
  /** Show the Outcome column in place of Status. Defaults to `true`; thread rows carry no outcome. */
  outcomeColumn?: boolean;
};

/**
 * Virtualized presentational list. Renders only the visible window via TanStack Virtual, and
 * uses DataList primitives for layout (CSS Grid with subgrid rows).
 */
export function TracesListView({
  traces,
  footer,
  errorDetails,
  filtersApplied,
  resource = 'traces',
  featuredTraceId,
  featuredSpanId,
  isBranchesMode,
  recentlyAddedKeys,
  columnPreferences = DEFAULT_TRACE_COLUMN_PREFERENCES,
  usageByTraceId,
  onTraceClick,
  sort,
  sortableFields = DEFAULT_SORTABLE_FIELDS,
  onSortChange,
  onFilterByField,
  listId = 'all-traces',
  outcomeColumn = true,
}: TracesListViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const columns = buildTraceListColumns(columnPreferences, { outcomeColumn });
  const columnKeys = buildTraceListColumnKeys(columnPreferences, { outcomeColumn });

  const virtualizer = useVirtualizer({
    count: traces.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  const { getRowProps } = useDataListKeyboard({
    count: traces.length,
    containerRef: scrollRef,
    onNavigate: index => virtualizer.scrollToIndex(index),
    global: true,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const paddingTop = virtualItems[0]?.start ?? 0;
  const paddingBottom =
    virtualItems.length > 0 ? Math.max(0, totalSize - (virtualItems[virtualItems.length - 1]?.end ?? 0)) : 0;

  return (
    <TracesDataList
      reorderable
      id={listId}
      columns={columns}
      columnKeys={columnKeys}
      fit="container"
      scrollRef={scrollRef}
      className="min-w-0"
    >
      <TracesListHeader
        traces={traces}
        columnPreferences={columnPreferences}
        outcomeColumn={outcomeColumn}
        sort={sort}
        sortableFields={sortableFields}
        onSortChange={onSortChange}
        onFilterByField={onFilterByField}
      />

      {traces.length === 0 ? (
        <TracesDataList.NoMatch
          message={filtersApplied ? `No ${resource} found for applied filters` : `No ${resource} found yet`}
        />
      ) : (
        <>
          <TracesDataList.Spacer height={paddingTop} />
          {virtualItems.map(vi => {
            const trace = traces[vi.index];
            if (!trace) return null;

            const isFeatured =
              trace.traceId === featuredTraceId && (featuredSpanId == null || trace.spanId === featuredSpanId);
            const rowKey = `${trace.traceId}:${trace.spanId ?? ''}`;
            const isRecentlyAdded = recentlyAddedKeys?.has(rowKey) ?? false;
            const displayDate = trace.startedAt ?? trace.createdAt;
            const usage = usageByTraceId?.get(trace.traceId);

            return (
              <TracesDataList.RowButton
                key={rowKey}
                ref={virtualizer.measureElement}
                data-index={vi.index}
                {...getRowProps(vi.index)}
                onClick={() => onTraceClick(trace)}
                featured={isFeatured}
                className={cn(isRecentlyAdded && 'animate-row-highlight')}
              >
                <TracesDataList.CreatedCell timestamp={displayDate} preset="day-time-seconds" />
                {hasTraceColumn(columnPreferences, 'type') && <TracesDataList.TypeCell entityType={trace.entityType} />}
                <TracesDataList.NameCell
                  name={trace.entityName || trace.name}
                  parentSpanId={trace.parentSpanId}
                  showLevelTooltip={isBranchesMode}
                />
                {hasTraceColumn(columnPreferences, 'input') && (
                  <TracesDataList.InputCell input={trace.inputPreview ?? getInputPreview(trace.input)} />
                )}
                {hasTraceColumn(columnPreferences, 'output') &&
                  (isFailedTrace(trace) ? (
                    <TraceErrorCell
                      errorPreview={trace.errorPreview}
                      details={errorDetails?.({
                        traceId: trace.traceId,
                        spanId: trace.spanId,
                        errorPreview: trace.errorPreview,
                      })}
                    />
                  ) : (
                    <TracesDataList.OutputCell
                      output={trace.outputPreview}
                      error={trace.errorPreview}
                      status={trace.status}
                    />
                  ))}
                {outcomeColumn ? (
                  <>
                    <TracesDataList.OutcomeCell outcome={trace.outcome} status={trace.status} />
                    <TracesDataList.StopReasonCell
                      stopReason={trace.stopReason}
                      stopReasonContext={trace.stopReasonContext}
                    />
                  </>
                ) : (
                  <TracesDataList.StatusCell status={trace.status} />
                )}
                {hasTraceColumn(columnPreferences, 'duration') && (
                  <DataList.NumberCell font="mono">
                    {formatDuration(getSpanDurationMs(trace.startedAt, trace.endedAt))}
                  </DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'traceCount') && (
                  <DataList.NumberCell>
                    {trace.traceCount === undefined ? undefined : formatCompactNumber(trace.traceCount)}
                  </DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'timeToFirstChunk') && (
                  <DataList.NumberCell font="mono">{formatDuration(trace.timeToFirstChunkMs)}</DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'timeToFirstToken') && (
                  <DataList.NumberCell font="mono">{formatDuration(trace.timeToFirstTokenMs)}</DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'endTime') && (
                  <TracesDataList.CreatedCell timestamp={trace.endedAt ?? ''} preset="day-time-seconds" />
                )}
                {hasTraceColumn(columnPreferences, 'environment') && (
                  <DataList.TextCell>{trace.environment || '—'}</DataList.TextCell>
                )}
                {hasTraceColumn(columnPreferences, 'model') && (
                  <DataList.TextCell>{trace.model || '—'}</DataList.TextCell>
                )}
                {hasTraceColumn(columnPreferences, 'provider') && (
                  <DataList.TextCell>{trace.provider || '—'}</DataList.TextCell>
                )}
                {hasTraceColumn(columnPreferences, 'inputTokens') && (
                  <DataList.NumberCell>
                    {usage?.inputTokens === undefined ? undefined : formatCompactNumber(usage.inputTokens)}
                  </DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'outputTokens') && (
                  <DataList.NumberCell>
                    {usage?.outputTokens === undefined ? undefined : formatCompactNumber(usage.outputTokens)}
                  </DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'totalTokens') && (
                  <DataList.NumberCell>
                    {(() => {
                      const total = sumTokens(usage);
                      return total === undefined ? undefined : formatCompactNumber(total);
                    })()}
                  </DataList.NumberCell>
                )}
                {hasTraceColumn(columnPreferences, 'estimatedCost') && (
                  <DataList.NumberCell>
                    {usage?.estimatedCost === undefined ? undefined : formatCost(usage.estimatedCost, usage.costUnit)}
                  </DataList.NumberCell>
                )}
                {columnPreferences.customColumns.map(field => (
                  <DataList.TextCell font="mono" key={field}>
                    {customColumnValue(trace, field) ?? undefined}
                  </DataList.TextCell>
                ))}
                {columnPreferences.metadataKeys.map(key => {
                  const value = formatTraceMetadataValue(trace.metadata, key);
                  return (
                    <DataList.TextCell font="mono" key={key}>
                      {value}
                    </DataList.TextCell>
                  );
                })}
              </TracesDataList.RowButton>
            );
          })}
          <TracesDataList.Spacer height={paddingBottom} />
          {footer}
        </>
      )}
    </TracesDataList>
  );
}

type TracesListHeaderProps = Pick<TracesListViewProps, 'traces' | 'sort' | 'onSortChange' | 'onFilterByField'> & {
  columnPreferences: TraceColumnPreferences;
  outcomeColumn: boolean;
  sortableFields: readonly TracesListSortField[];
};

/** The column headers, sortable where the host sorts, with an `is <value>` filter on custom columns. */
function TracesListHeader({
  traces,
  columnPreferences,
  outcomeColumn,
  sort,
  sortableFields,
  onSortChange,
  onFilterByField,
}: TracesListHeaderProps) {
  const isSortable = (field: TracesListSortField) => !!onSortChange && sortableFields.includes(field);
  const sortFor = (field: TracesListSortField) => (sort?.field === field ? sort.direction : undefined);
  const handleSortChange = (direction: DataListSort, field: TracesListSortField) =>
    onSortChange?.({ field, direction });

  return (
    <TracesDataList.Top>
      {isSortable('startedAt') ? (
        <TracesDataList.SortableTopCell sortKey="startedAt" sort={sortFor('startedAt')} onSortChange={handleSortChange}>
          Start
        </TracesDataList.SortableTopCell>
      ) : (
        <TracesDataList.TopCell>Start</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'type') && <TracesDataList.TopCell>Primitive type</TracesDataList.TopCell>}
      <TracesDataList.TopCell>Primitive name</TracesDataList.TopCell>
      {hasTraceColumn(columnPreferences, 'input') && <TracesDataList.TopCell>Input</TracesDataList.TopCell>}
      {hasTraceColumn(columnPreferences, 'output') && <TracesDataList.TopCell>Output</TracesDataList.TopCell>}
      {outcomeColumn ? (
        <>
          <TracesDataList.TopCell>Outcome</TracesDataList.TopCell>
          <TracesDataList.TopCell>Stop reason</TracesDataList.TopCell>
        </>
      ) : (
        <TracesDataList.TopCell>Status</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'duration') && (
        <TracesDataList.TopCell className="justify-end text-right">Duration</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'traceCount') && (
        <TracesDataList.TopCellWithTooltip
          tooltip="Messages sent in this thread, counting the whole thread, not just the selected time range"
          className="justify-end text-right"
        >
          Messages
        </TracesDataList.TopCellWithTooltip>
      )}
      {hasTraceColumn(columnPreferences, 'timeToFirstChunk') &&
        (isSortable('timeToFirstChunkMs') ? (
          <TracesDataList.SortableTopCell
            sortKey="timeToFirstChunkMs"
            sort={sortFor('timeToFirstChunkMs')}
            onSortChange={handleSortChange}
            label="Time to first chunk"
            align="end"
          >
            <AbbreviatedLabel abbreviation="TTFC" title="Time to first chunk" />
          </TracesDataList.SortableTopCell>
        ) : (
          <TracesDataList.TopCellWithTooltip tooltip="Time to first chunk" className="justify-end text-right">
            TTFC
          </TracesDataList.TopCellWithTooltip>
        ))}
      {hasTraceColumn(columnPreferences, 'timeToFirstToken') &&
        (isSortable('timeToFirstTokenMs') ? (
          <TracesDataList.SortableTopCell
            sortKey="timeToFirstTokenMs"
            sort={sortFor('timeToFirstTokenMs')}
            onSortChange={handleSortChange}
            label="Time to first token"
            align="end"
          >
            <AbbreviatedLabel abbreviation="TTFT" title="Time to first token" />
          </TracesDataList.SortableTopCell>
        ) : (
          <TracesDataList.TopCellWithTooltip tooltip="Time to first token" className="justify-end text-right">
            TTFT
          </TracesDataList.TopCellWithTooltip>
        ))}
      {hasTraceColumn(columnPreferences, 'endTime') && <TracesDataList.TopCell>End</TracesDataList.TopCell>}
      {hasTraceColumn(columnPreferences, 'environment') && <TracesDataList.TopCell>Environment</TracesDataList.TopCell>}
      {hasTraceColumn(columnPreferences, 'model') && <TracesDataList.TopCell>Model</TracesDataList.TopCell>}
      {hasTraceColumn(columnPreferences, 'provider') && <TracesDataList.TopCell>Provider</TracesDataList.TopCell>}
      {hasTraceColumn(columnPreferences, 'inputTokens') && (
        <TracesDataList.TopCell className="justify-end text-right">Input tokens</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'outputTokens') && (
        <TracesDataList.TopCell className="justify-end text-right">Output tokens</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'totalTokens') && (
        <TracesDataList.TopCell className="justify-end text-right">Total tokens</TracesDataList.TopCell>
      )}
      {hasTraceColumn(columnPreferences, 'estimatedCost') && (
        <TracesDataList.TopCell className="justify-end text-right">Est. cost</TracesDataList.TopCell>
      )}
      {columnPreferences.customColumns.map(field => {
        const label = TRACE_CUSTOM_COLUMN_LABELS[field];
        const filterValues = onFilterByField ? distinctCustomColumnValues(traces, field) : [];
        if (!onFilterByField || filterValues.length === 0) {
          return <TracesDataList.TopCell key={field}>{label}</TracesDataList.TopCell>;
        }
        return (
          <TracesDataList.TopCell key={field} className="overflow-visible">
            <DropdownMenu>
              <DropdownMenu.Trigger
                render={
                  <button
                    type="button"
                    className={cn('flex min-w-0 items-center gap-1 rounded-sm hover:text-foreground', focusRing)}
                  >
                    <span className="min-w-0 truncate">{label}</span>
                    <IconFilter2 aria-hidden className="size-[1.2em] shrink-0" />
                  </button>
                }
              />
              <DropdownMenu.Content align="start">
                <DropdownMenu.Label>Filter by value</DropdownMenu.Label>
                {filterValues.map(value => (
                  <DropdownMenu.Item key={value} onSelect={() => onFilterByField(field, value)}>
                    <Txt as="span" variant="body-sm" font="mono" className="min-w-0 truncate">
                      {value}
                    </Txt>
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu>
          </TracesDataList.TopCell>
        );
      })}
      {columnPreferences.metadataKeys.map(key => (
        <TracesDataList.TopCellWithTooltip key={key} tooltip={key}>
          {key}
        </TracesDataList.TopCellWithTooltip>
      ))}
    </TracesDataList.Top>
  );
}

export type TracesListViewSkeletonProps = Pick<
  TracesListViewProps,
  'columnPreferences' | 'outcomeColumn' | 'resource' | 'listId'
>;

/** The list while the host loads its first page: the same columns and headers, skeleton rows under them. */
export function TracesListViewSkeleton({
  columnPreferences = DEFAULT_TRACE_COLUMN_PREFERENCES,
  outcomeColumn = true,
  resource = 'traces',
  listId = 'all-traces',
}: TracesListViewSkeletonProps) {
  const columns = buildTraceListColumns(columnPreferences, { outcomeColumn });
  const columnKeys = buildTraceListColumnKeys(columnPreferences, { outcomeColumn });
  return (
    <div role="status" aria-label={`Loading ${resource}`} className="h-full min-h-0">
      <TracesDataList
        reorderable
        id={listId}
        columns={columns}
        columnKeys={columnKeys}
        fit="container"
        className="min-w-0"
      >
        <TracesListHeader
          traces={[]}
          columnPreferences={columnPreferences}
          outcomeColumn={outcomeColumn}
          sortableFields={DEFAULT_SORTABLE_FIELDS}
        />
        <DataListSkeletonRows columnCount={splitColumns(columns).length} />
      </TracesDataList>
    </div>
  );
}

export interface TracesListLoadMoreProps {
  /** Loads the next page. Called each time the end of the list scrolls into view while this part is shown. */
  onLoadMore: () => void;
}

/**
 * The end of the list, while the host has another page: it asks for the next page once it scrolls into
 * view. Render `TracesListLoadingMore` in its place while that page loads.
 */
export function TracesListLoadMore({ onLoadMore }: TracesListLoadMoreProps) {
  const [sentinel, setSentinel] = useState<HTMLDivElement>();
  const loadMore = useEffectEvent(onLoadMore);

  useEffect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) loadMore();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel]);

  // Zero-height so it adds no trailing space below the last row; the observer still fires for it at the edge.
  return <div ref={node => setSentinel(node ?? undefined)} aria-hidden className="col-span-full -mt-px" />;
}

/** Under the rows while the host loads the next page. */
export function TracesListLoadingMore({ resource = 'traces' }: Pick<TracesListViewProps, 'resource'>) {
  return (
    <div role="status" aria-label={`Loading more ${resource}`} className="col-span-full flex justify-center py-4">
      <Txt variant="body" tone="muted">
        Loading more {resource}…
      </Txt>
    </div>
  );
}
