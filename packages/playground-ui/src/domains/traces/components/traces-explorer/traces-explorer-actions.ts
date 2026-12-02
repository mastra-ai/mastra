import {
  buildTraceListFilters,
  ROOT_ENTITY_TYPE_OPTIONS,
  TRACE_STATUS_VALUES,
  traceQueryUnqueryableFieldIds,
} from '../../trace-filters';
import type {
  EntityOptions,
  TraceFilterGroup,
  TraceFilterToken,
  TraceQueryFieldSupport,
  TraceStatusFilter,
} from '../../trace-filters';
import { buildTraceQueryRequest, TRACE_QUERY_UNSUPPORTED_FILTER_FIELDS } from '../../trace-query-filters';
import type { SpanTab, TraceDatePreset } from '../../types';
import type { TraceSpanView } from '../trace-panel';

export type TracesSelection = {
  traceId?: string;
  spanId?: string;
  spanTab?: SpanTab;
  spanView: TraceSpanView;
  scoreId?: string;
  highlightSpanIds: string[];
  /**
   * The open trace's full thread is stacked above its drawer. Part of the selection so a host that keeps
   * the selection (e.g. in the URL) restores exactly what was on screen; selecting a trace clears it.
   */
  threadOpen?: boolean;
};

/** `rootEntityType` and `status` are tokens too (`fieldId: 'rootEntityType' | 'status'`), like every other filter. */
export type TracesFilters = {
  datePreset: TraceDatePreset;
  /** Only read when `datePreset` is `custom`. */
  dateFrom?: Date;
  /** Only read when `datePreset` is `custom`. */
  dateTo?: Date;
  tokens: TraceFilterToken[];
  groups: TraceFilterGroup[];
};

export type TracesSortDirection = 'asc' | 'desc';

/** Fields the traces list can be sorted by, named like the trace query's `orderBy` fields. */
export const TRACES_SORT_FIELDS = ['startedAt', 'timeToFirstChunkMs', 'timeToFirstTokenMs'] as const;
export type TracesSortField = (typeof TRACES_SORT_FIELDS)[number];

export type TracesSort = { field: TracesSortField; direction: TracesSortDirection };

export const DEFAULT_TRACES_SORT: TracesSort = { field: 'startedAt', direction: 'desc' };

/** What the explorer emits on every change: filters and selection move together (a filter edit clears the selection). */
export type TracesExplorerState = { selection: TracesSelection; filters: TracesFilters };

export const EMPTY_TRACES_SELECTION: TracesSelection = { spanView: 'tree', highlightSpanIds: [] };

export const DEFAULT_TRACES_FILTERS: TracesFilters = { datePreset: 'last-7d', tokens: [], groups: [] };

const DAY_MS = 24 * 60 * 60 * 1000;
const PRESET_MS: Partial<Record<TraceDatePreset, number>> = {
  'last-24h': DAY_MS,
  'last-3d': 3 * DAY_MS,
  'last-7d': 7 * DAY_MS,
  'last-14d': 14 * DAY_MS,
  'last-30d': 30 * DAY_MS,
};

export const isSelectionEmpty = (selection: TracesSelection) =>
  !selection.traceId &&
  !selection.spanId &&
  !selection.spanTab &&
  !selection.scoreId &&
  !selection.threadOpen &&
  selection.highlightSpanIds.length === 0;

/** Keeps the span view: it is a display preference, not part of what is selected. */
export const clearSelection = (selection: TracesSelection): TracesSelection => ({
  spanView: selection.spanView,
  highlightSpanIds: [],
});

/** Another trace opens on its own drawer: the thread, span and score of the previous one go with it. */
export const selectTrace = (selection: TracesSelection, traceId: string | null): TracesSelection =>
  traceId ? { traceId, spanView: selection.spanView, highlightSpanIds: [] } : clearSelection(selection);

/** Only an open trace has a thread to open. */
export const openThread = (selection: TracesSelection): TracesSelection =>
  !selection.traceId || selection.threadOpen ? selection : { ...selection, threadOpen: true };

export const closeThread = (selection: TracesSelection): TracesSelection => {
  if (!selection.threadOpen) return selection;
  const { threadOpen: _closed, ...rest } = selection;
  return rest;
};

/**
 * The open tab stays, so stepping through spans compares the same tab; the score belongs to the
 * previous span and is dropped with it.
 */
export const selectSpan = (selection: TracesSelection, spanId: string | null): TracesSelection => {
  if ((spanId ?? undefined) === selection.spanId) return selection;
  return { ...selection, spanId: spanId ?? undefined, scoreId: undefined };
};

export const setSpanTab = (selection: TracesSelection, tab: SpanTab): TracesSelection => {
  if (tab === selection.spanTab) return selection;
  return { ...selection, spanTab: tab === 'details' ? undefined : tab, scoreId: undefined };
};

export const setSpanView = (selection: TracesSelection, spanView: TraceSpanView): TracesSelection =>
  spanView === selection.spanView ? selection : { ...selection, spanView };

export const selectScore = (selection: TracesSelection, scoreId: string | null): TracesSelection =>
  (scoreId ?? undefined) === selection.scoreId ? selection : { ...selection, scoreId: scoreId ?? undefined };

export const highlightSpans = (selection: TracesSelection, spanIds: string[]): TracesSelection => {
  const unchanged =
    spanIds.length === selection.highlightSpanIds.length &&
    spanIds.every((id, index) => id === selection.highlightSpanIds[index]);
  return unchanged ? selection : { ...selection, highlightSpanIds: spanIds };
};

export const applyFilterTokens = (
  filters: TracesFilters,
  tokens: TraceFilterToken[],
  groups: TraceFilterGroup[],
): TracesFilters => ({ ...filters, tokens, groups });

/** Switching to `custom` keeps the current dates so the picker opens on them; any other preset drops them. */
export const applyDatePreset = (filters: TracesFilters, datePreset: TraceDatePreset): TracesFilters =>
  datePreset === 'custom' ? { ...filters, datePreset } : { datePreset, tokens: filters.tokens, groups: filters.groups };

// The picker can report a date right after switching away from `custom`; those are ignored.
export const applyDate = (filters: TracesFilters, date: Date | undefined, end: 'from' | 'to'): TracesFilters => {
  if (filters.datePreset !== 'custom') return filters;
  return end === 'from' ? { ...filters, dateFrom: date } : { ...filters, dateTo: date };
};

export const applyDateRange = (
  filters: TracesFilters,
  dateFrom: Date | undefined,
  dateTo: Date | undefined,
): TracesFilters => (filters.datePreset === 'custom' ? { ...filters, dateFrom, dateTo } : filters);

const isQueryableToken = (token: TraceFilterToken, unqueryableFieldIds: ReadonlySet<string>) => {
  if (token.fieldId === 'status' && token.value === 'running') return false;
  if (TRACE_QUERY_UNSUPPORTED_FILTER_FIELDS.has(token.fieldId)) return false;
  return !unqueryableFieldIds.has(token.fieldId);
};

/**
 * Drops the top-level tokens the trace query can't run, so no chip advertises a filter with no effect.
 * Groups pass through and stay visible in the bar: `buildTracesQueryRequest` leaves their unqueryable
 * conditions out of the query. Returns the same object when nothing is dropped.
 */
export const sanitizeTracesFilters = (filters: TracesFilters, support: TraceQueryFieldSupport): TracesFilters => {
  const unqueryableFieldIds = traceQueryUnqueryableFieldIds(support);
  const tokens = filters.tokens.filter(
    token =>
      isQueryableToken(token, unqueryableFieldIds) && (support.withTokenSearch || token.operatorId !== 'hasAllTokens'),
  );
  return tokens.length === filters.tokens.length ? filters : { ...filters, tokens };
};

const selectsRunning = (node: TraceFilterGroup | TraceFilterToken): boolean => {
  if ('nodes' in node) return node.nodes.some(selectsRunning);
  if (node.fieldId !== 'status') return false;
  return Array.isArray(node.value) ? node.value.includes('running') : node.value === 'running';
};

/** Whether a status filter asks for `running`, which the trace query can't express and drops. */
export const selectsRunningStatus = (filters: TracesFilters): boolean =>
  filters.tokens.some(selectsRunning) || filters.groups.some(selectsRunning);

/** Only positive tokens select a value; an excluded status or entity type selects nothing. */
const tokenValue = (tokens: TraceFilterToken[], fieldId: string) => {
  const token = tokens.find(token => token.fieldId === fieldId);
  if (!token || (token.operatorId && token.operatorId !== 'is' && token.operatorId !== 'in')) return undefined;
  return typeof token.value === 'string' ? token.value : undefined;
};

export const getSelectedEntityOption = (tokens: TraceFilterToken[]): EntityOptions | undefined => {
  const value = tokenValue(tokens, 'rootEntityType');
  return ROOT_ENTITY_TYPE_OPTIONS.find(option => option.entityType === value);
};

export const getSelectedStatus = (tokens: TraceFilterToken[]): TraceStatusFilter | undefined => {
  const value = tokenValue(tokens, 'status');
  return value && TRACE_STATUS_VALUES.has(value as TraceStatusFilter) ? (value as TraceStatusFilter) : undefined;
};

type TracesQueryWindow = { filters: TracesFilters; dateFrom?: Date; dateTo?: Date };

/** The trace query for the (sanitized) filters and the resolved date window. */
export const buildTracesQueryRequest = ({
  filters,
  dateFrom,
  dateTo,
  now,
  ...support
}: TracesQueryWindow & TraceQueryFieldSupport & { now: Date }) =>
  buildTraceQueryRequest({
    rootEntityType: getSelectedEntityOption(filters.tokens)?.entityType,
    status: getSelectedStatus(filters.tokens),
    dateFrom,
    dateTo,
    tokens: filters.tokens,
    groups: filters.groups,
    excludedFieldIds: traceQueryUnqueryableFieldIds(support),
    withTokenSearch: support.withTokenSearch,
    now,
  });

/** The `listTracesLight` filters for servers without the trace query API (no groups there). */
export const buildTracesLegacyFilters = ({ filters, dateFrom, dateTo }: TracesQueryWindow) =>
  buildTraceListFilters({
    rootEntityType: getSelectedEntityOption(filters.tokens)?.entityType,
    status: getSelectedStatus(filters.tokens),
    dateFrom,
    dateTo,
    tokens: filters.tokens,
  });

/** Rolling presets start `PRESET_MS` before now and stay open-ended; `all` is open on both ends. */
export const resolveTracesDateWindow = (
  datePreset: TraceDatePreset,
  dateFrom: Date | undefined,
  dateTo: Date | undefined,
  now: Date = new Date(),
): { dateFrom?: Date; dateTo?: Date } => {
  if (datePreset === 'custom') return { dateFrom, dateTo };
  const ms = PRESET_MS[datePreset];
  return { dateFrom: ms ? new Date(now.getTime() - ms) : undefined, dateTo: undefined };
};
