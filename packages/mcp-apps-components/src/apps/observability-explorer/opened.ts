import {
  DEFAULT_TRACES_FILTERS,
  DEFAULT_TRACES_SORT,
  TRACES_SORT_FIELDS,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesFilters, TracesSort } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { OpenedTraceFilter } from '../../shared/mcp-fetch';
import type { MetricsOpening } from './metrics-tab';
import { logArgsToParams, metricsArgsToFilters, whereToTraceFilters } from './opened-filters';
import type { View } from './view-labels';

export type Args = Record<string, unknown>;

/**
 * What the model asked for when it opened the app: the tab its tool belongs to, and the tool's arguments as
 * the starting traces or logs view. `query` is the part of them Studio's filter bars can't draw, applied to
 * every query and shown above the list.
 */
export type Opened = {
  view: View;
  filter?: OpenedTraceFilter;
  filters: TracesFilters;
  sort: TracesSort;
  /** The logs tab's starting search params, as Studio's logs URL. */
  logParams: string;
  /** The metrics tab's starting time range and chips, from `analyze_metrics` filters. */
  metrics?: MetricsOpening;
};

/** Logs list arguments that are paging or sort, which the logs tab sets itself. */
const LOG_PAGING_ARGS = new Set(['page', 'perPage', 'field', 'direction', 'orderBy', 'pagination']);

/** The model's `list_logs` arguments: the time range becomes the tab's range, the rest stays applied. */
function toOpenedLogs(args: Args | undefined, opened: Opened): Opened {
  opened.view = 'logs';
  const timestamp = args?.timestamp as { start?: string; end?: string } | undefined;
  const dates = new URLSearchParams();
  if (timestamp?.start || timestamp?.end) {
    dates.set('datePreset', 'custom');
    if (timestamp.start) dates.set('dateFrom', new Date(timestamp.start).toISOString());
    if (timestamp.end) dates.set('dateTo', new Date(timestamp.end).toISOString());
  }
  const logs = Object.fromEntries(
    Object.entries(args ?? {}).filter(
      ([key, value]) => key !== 'timestamp' && !LOG_PAGING_ARGS.has(key) && value != null,
    ),
  );
  // The filters the logs filter bar can draw become its chips; the rest stays applied, shown above the list.
  const { params, rest } = logArgsToParams(logs, dates);
  opened.logParams = params.toString();
  if (rest) opened.filter = { logs: rest };
  return opened;
}

/**
 * `query_traces` arguments become the explorer's starting time range, sort, and filter chips. The parts of
 * `where` the filter bar can't draw, and `textSearch`, stay applied to every trace query, shown above the
 * list where they can be cleared. `list_traces` opens on the default view.
 */
export function toOpened(tool: string | undefined, args: Args | undefined): Opened {
  const opened: Opened = { view: 'traces', filters: DEFAULT_TRACES_FILTERS, sort: DEFAULT_TRACES_SORT, logParams: '' };
  if (tool === 'list_logs') return toOpenedLogs(args, opened);
  if (tool === 'analyze_metrics') {
    opened.view = 'metrics';
    opened.metrics = metricsArgsToFilters(args?.filters);
    return opened;
  }
  const timeRange = args?.timeRange as { from?: string; to?: string } | undefined;
  if (!timeRange?.from || !timeRange.to) return opened;
  opened.filters = {
    ...DEFAULT_TRACES_FILTERS,
    datePreset: 'custom',
    dateFrom: new Date(timeRange.from),
    dateTo: new Date(timeRange.to),
  };
  const order = (args?.orderBy as { field?: string; direction?: 'asc' | 'desc' }[] | undefined)?.[0];
  if (order?.field && (TRACES_SORT_FIELDS as readonly string[]).includes(order.field) && order.direction) {
    opened.sort = { field: order.field as TracesSort['field'], direction: order.direction };
  }
  // The predicate's conditions the filter bar can draw become its chips; the rest stays applied, shown above it.
  const { tokens, groups, rest } = whereToTraceFilters(args?.where);
  opened.filters = { ...opened.filters, tokens, groups };
  if (rest || args?.textSearch) opened.filter = { where: rest, textSearch: args?.textSearch };
  return opened;
}

/** The opened query's trace predicate, as shown above the trace list. */
export function traceQuery(filter: OpenedTraceFilter | undefined): Args | undefined {
  const query = Object.fromEntries(
    Object.entries({ where: filter?.where, textSearch: filter?.textSearch }).filter(([, v]) => v),
  );
  return Object.keys(query).length > 0 ? query : undefined;
}
