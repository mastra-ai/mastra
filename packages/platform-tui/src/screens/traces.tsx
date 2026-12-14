import type {
  ListPlatformTracesInput,
  MastraProject,
  PlatformLogRecord,
  PlatformObservability,
  PlatformObservabilityPage,
  PlatformSpanDetail,
  PlatformSpanSummary,
  PlatformTraceStatus,
  PlatformTraceSummary,
  PlatformTraceTimeline,
} from '@mastra/platform';
import { PlatformObservabilitySetupError } from '@mastra/platform';
import { Box, Text, useInput } from 'ink';
import { useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { StateView, errorState } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { TextField } from '../components/text-field.js';
import { describeError, redactText, safeText } from '../conversation.js';
import { fit, formatDuration, formatTime, payloadText, wrapLines } from '../format.js';
import { RefreshContext, useKeyHandler } from '../navigation.js';
import type { TraceLink, WorkspaceScope } from '../navigation.js';
import { useTheme } from '../theme.js';
import type { Theme } from '../theme.js';

type Filters = Omit<ListPlatformTracesInput, 'page' | 'perPage' | 'signal' | 'allEnvironments'>;
type View = 'list' | 'trace' | 'logs';

const perPage = 25;
const tabs = ['Overview', 'Input', 'Output', 'Attributes'] as const;
const filterHelp = 'status:error agent:ID run:ID thread:ID resource:ID trace:ID since:DATE until:DATE';

/** Parses the filter bar, e.g. `status:error agent:support since:2026-12-14`. */
export function parseFilters(text: string): { filters: Filters } | { error: string } {
  const filters: Filters = {};
  for (const token of text.trim().split(/\s+/).filter(Boolean)) {
    const at = token.indexOf(':');
    if (at <= 0) return { error: `"${token}" is not a filter. Use key:value, for example status:error.` };
    const key = token.slice(0, at).toLowerCase();
    const value = token.slice(at + 1);
    if (!value) return { error: `${key} needs a value.` };
    switch (key) {
      case 'status':
        if (value !== 'success' && value !== 'error' && value !== 'running')
          return { error: 'status is success, error or running.' };
        filters.status = value as PlatformTraceStatus;
        break;
      case 'agent':
        filters.agentId = value;
        break;
      case 'run':
        filters.runId = value;
        break;
      case 'thread':
        filters.threadId = value;
        break;
      case 'resource':
        filters.resourceId = value;
        break;
      case 'trace':
        filters.traceId = value;
        break;
      case 'since':
      case 'until':
        if (Number.isNaN(Date.parse(value)))
          return { error: `${key} needs a date such as 2026-12-14 or 2026-12-14T09:00Z.` };
        if (key === 'since') filters.startedAfter = value;
        else filters.startedBefore = value;
        break;
      default:
        return { error: `Unknown filter "${key}". Use ${filterHelp}.` };
    }
  }
  return { filters };
}

export function describeFilters(filters: Filters): string {
  return [
    filters.status && `status:${filters.status}`,
    filters.agentId && `agent:${filters.agentId}`,
    filters.runId && `run:${filters.runId}`,
    filters.threadId && `thread:${filters.threadId}`,
    filters.resourceId && `resource:${filters.resourceId}`,
    filters.traceId && `trace:${filters.traceId}`,
    filters.startedAfter && `since:${String(filters.startedAfter)}`,
    filters.startedBefore && `until:${String(filters.startedBefore)}`,
  ]
    .filter(Boolean)
    .join(' ');
}

function setupState(error: unknown): ViewState {
  if (!(error instanceof PlatformObservabilitySetupError)) return errorState(error);
  const message = describeError(error);
  if (error.problem === 'missing_endpoint' || error.problem === 'invalid_endpoint')
    return {
      kind: 'setup',
      message: `${message}. Set MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS to a JSON map of region to query URL, such as {"us":"https://…","eu":"https://…"}, restart, or press r after fixing it. Nothing was sent to another region.`,
    };
  return { kind: 'setup', message: `${message}. Nothing was queried.` };
}

const statusOf = (error: unknown) =>
  typeof error === 'object' && error !== null && 'status' in error ? (error as { status: unknown }).status : undefined;

interface TreeRow {
  span: PlatformSpanSummary;
  depth: number;
  /** The span names a parent the trace doesn't contain. */
  orphan: boolean;
}

/** Orders spans as a tree by parent, keeping spans whose parent is missing as roots. */
export function spanTree(spans: PlatformSpanSummary[]): TreeRow[] {
  const ids = new Set(spans.map(span => span.spanId));
  const children = new Map<string | null, PlatformSpanSummary[]>();
  for (const span of spans) {
    const parent = span.parentSpanId && ids.has(span.parentSpanId) ? span.parentSpanId : null;
    children.set(parent, [...(children.get(parent) ?? []), span]);
  }
  const order = (a: PlatformSpanSummary, b: PlatformSpanSummary) =>
    (a.startedAt ?? '\uffff').localeCompare(b.startedAt ?? '\uffff');
  const rows: TreeRow[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const span of [...(children.get(parent) ?? [])].sort(order)) {
      if (visited.has(span.spanId)) continue;
      visited.add(span.spanId);
      rows.push({ span, depth, orphan: span.parentSpanId !== null && !ids.has(span.parentSpanId) });
      walk(span.spanId, depth + 1);
    }
  };
  walk(null, 0);
  // Spans in a parent cycle are never reached from a root; list them rather than drop them.
  for (const span of spans) if (!visited.has(span.spanId)) rows.push({ span, depth: 0, orphan: true });
  return rows;
}

function mark(status: PlatformTraceStatus, theme: Theme): { text: string; color: string } {
  if (status === 'error') return { text: '✕', color: theme.error };
  if (status === 'running') return { text: '◌', color: theme.warning };
  return { text: '●', color: theme.success };
}

export function Traces({
  project,
  scope,
  link,
  height,
  width,
  active,
  visible,
}: {
  project: MastraProject;
  scope: WorkspaceScope;
  /** Set when a conversation asks for its trace. */
  link?: TraceLink;
  height: number;
  width: number;
  active: boolean;
  visible: boolean;
}) {
  const theme = useTheme();
  const refresh = useContext(RefreshContext);
  const [observability, setObservability] = useState<PlatformObservability>();
  const [setup, setSetup] = useState<ViewState | undefined>();
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [reload, setReload] = useState(0);
  const [view, setView] = useState<View>('list');
  const [notice, setNotice] = useState('');

  const [filters, setFilters] = useState<Filters>({});
  const [linked, setLinked] = useState<TraceLink>();
  const [page, setPage] = useState(0);
  const [traces, setTraces] = useState<PlatformObservabilityPage<PlatformTraceSummary>>();
  const [listState, setListState] = useState<ViewState>();
  const [cursor, setCursor] = useState(0);
  const loadedList = useRef('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [filterError, setFilterError] = useState('');

  const [traceId, setTraceId] = useState<string>();
  const [timeline, setTimeline] = useState<PlatformTraceTimeline>();
  const [traceState, setTraceState] = useState<ViewState>();
  const [spanCursor, setSpanCursor] = useState(0);
  const [detail, setDetail] = useState<PlatformSpanDetail>();
  const [detailState, setDetailState] = useState<ViewState>();
  const [tab, setTab] = useState(0);
  const [detailScroll, setDetailScroll] = useState(0);

  const [logsTrace, setLogsTrace] = useState<string>();
  const [logPage, setLogPage] = useState(0);
  const [logs, setLogs] = useState<PlatformLogRecord[]>([]);
  const [logInfo, setLogInfo] = useState<PlatformObservabilityPage<PlatformLogRecord>>();
  const [logState, setLogState] = useState<ViewState>();
  const [logCursor, setLogCursor] = useState(0);

  function retry() {
    setNotice('');
    if (observability) setReload(value => value + 1);
    else setSetupAttempt(value => value + 1);
  }

  // Ctrl+R reloads only while this section is on screen.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const seenRefresh = useRef(refresh);
  const retryRef = useRef(retry);
  retryRef.current = retry;
  useEffect(() => {
    if (refresh === seenRefresh.current) return;
    seenRefresh.current = refresh;
    if (visibleRef.current) retryRef.current();
  }, [refresh]);

  // The environment only filters results; the SDK always queries the project's own region.
  useEffect(() => {
    const controller = new AbortController();
    setObservability(undefined);
    setSetup({ kind: 'loading', message: 'Finding where this project’s traces are stored…' });
    project
      .getObservability({ environmentId: scope.environmentId, signal: controller.signal })
      .then(handle => {
        if (controller.signal.aborted) return;
        setObservability(handle);
        setSetup(undefined);
      })
      .catch(error => {
        if (!controller.signal.aborted) setSetup(setupState(error));
      });
    return () => controller.abort();
  }, [project, scope.environmentId, setupAttempt]);

  useEffect(() => {
    if (!link) return;
    setLinked(link);
    setPage(0);
    setCursor(0);
    setEditing(false);
    if (link.traceId) {
      setTraceId(link.traceId);
      setSpanCursor(0);
      setTab(0);
      setView('trace');
    } else setView('list');
  }, [link]);

  // Trace list (or the lookup for a linked conversation without a trace ID).
  useEffect(() => {
    if (!observability || linked?.traceId) return;
    const controller = new AbortController();
    const query = linked
      ? { ...(linked.runId ? { runId: linked.runId } : { threadId: linked.threadId }), allEnvironments: true }
      : filters;
    const key = JSON.stringify([observability.environment?.id, query, page]);
    if (key !== loadedList.current) setTraces(undefined);
    setListState({ kind: 'loading', message: 'Loading traces…' });
    observability
      .listTraces({ ...query, page, perPage, signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        loadedList.current = key;
        setTraces(result);
        setCursor(value => Math.min(value, Math.max(0, result.items.length - 1)));
        if (linked && result.items.length === 0) {
          setListState({
            kind: 'pending',
            message: `No trace is indexed for this conversation’s ${linked.runId ? 'latest run' : 'thread'} yet. Traces can take a minute to appear; press r to check again.`,
          });
        } else if (linked && result.items.length === 1 && page === 0 && !result.hasMore) {
          setListState(undefined);
          setTraceId(result.items[0]!.traceId);
          setSpanCursor(0);
          setTab(0);
          setView('trace');
        } else if (result.items.length === 0) {
          setListState({
            kind: 'empty',
            message: describeFilters(filters)
              ? 'No traces match these filters.'
              : observability.environment
                ? `No traces recorded in ${observability.environment.name}.`
                : 'No traces recorded in this project.',
          });
        } else setListState(undefined);
      })
      .catch(error => {
        if (!controller.signal.aborted) setListState(errorState(error));
      });
    return () => controller.abort();
  }, [observability, filters, page, linked, reload]);

  // Timeline: light spans only. Payloads load for the selected span.
  useEffect(() => {
    if (!observability || !traceId) return;
    const controller = new AbortController();
    setTimeline(current => (current?.traceId === traceId ? current : undefined));
    setTraceState({ kind: 'loading', message: `Loading trace ${traceId}…` });
    observability
      .getTrace(traceId, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setTimeline(result);
        setTraceState(
          result.spans.length
            ? undefined
            : { kind: 'pending', message: `Trace ${traceId} has no spans yet. Press r to check again.` },
        );
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        setTraceState(
          statusOf(error) === 404
            ? {
                kind: 'pending',
                message: `Trace ${traceId} is not indexed yet. Traces can take a minute to appear; press r to check again.`,
              }
            : errorState(error),
        );
      });
    return () => controller.abort();
  }, [observability, traceId, reload]);

  const tree = timeline ? spanTree(timeline.spans) : [];
  const selected = tree[Math.min(spanCursor, Math.max(0, tree.length - 1))];
  const spanId = view === 'trace' && timeline?.traceId === traceId ? selected?.span.spanId : undefined;
  useEffect(() => {
    if (!observability || !traceId || !spanId) return;
    const controller = new AbortController();
    setDetail(current => (current?.spanId === spanId && current.traceId === traceId ? current : undefined));
    setDetailState({ kind: 'loading', message: 'Loading span…' });
    observability
      .getSpan(traceId, spanId, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setDetail(result);
        setDetailState(undefined);
      })
      .catch(error => {
        if (!controller.signal.aborted) setDetailState(errorState(error));
      });
    return () => controller.abort();
  }, [observability, traceId, spanId, reload]);

  useEffect(() => {
    if (!observability || view !== 'logs') return;
    const controller = new AbortController();
    setLogState({ kind: 'loading', message: 'Loading logs…' });
    // A trace's logs are exact by trace ID, like the trace itself; scope logs keep the environment filter.
    observability
      .listLogs({
        ...(logsTrace ? { traceId: logsTrace, allEnvironments: true } : {}),
        page: logPage,
        perPage,
        signal: controller.signal,
      })
      .then(result => {
        if (controller.signal.aborted) return;
        setLogs(result.items);
        setLogInfo(result);
        setLogCursor(value => Math.min(value, Math.max(0, result.items.length - 1)));
        setLogState(
          result.items.length ? undefined : { kind: 'empty', message: 'No logs recorded for this selection.' },
        );
      })
      .catch(error => {
        if (!controller.signal.aborted) setLogState(errorState(error));
      });
    return () => controller.abort();
  }, [observability, view, logsTrace, logPage, reload]);

  function openTrace(id: string) {
    setTraceId(id);
    setSpanCursor(0);
    setTab(0);
    setDetailScroll(0);
    setView('trace');
  }

  function openLogs(trace?: string) {
    setLogsTrace(trace);
    setLogPage(0);
    setLogCursor(0);
    setLogs([]);
    setView('logs');
  }

  useKeyHandler(
    'escape',
    () => {
      if (editing) {
        setEditing(false);
        setFilterError('');
      } else if (view === 'logs') setView(logsTrace ? 'trace' : 'list');
      else if (view === 'trace') {
        setView('list');
        if (linked?.traceId) setLinked(undefined);
      } else setLinked(undefined);
      return true;
    },
    active && (editing || view !== 'list' || Boolean(linked)),
  );

  const items = traces?.items ?? [];
  useInput(
    (input, key) => {
      if (input === 'r') return retry();
      if (view === 'list') {
        if (key.upArrow) setCursor(Math.max(0, cursor - 1));
        if (key.downArrow) setCursor(Math.min(items.length - 1, cursor + 1));
        if (key.return && items[cursor]) openTrace(items[cursor]!.traceId);
        if (input === '/') {
          setDraft(describeFilters(filters));
          setFilterError('');
          setEditing(true);
        }
        if ((input === 'n' || key.pageDown) && traces?.hasMore) {
          setPage(page + 1);
          setCursor(0);
        }
        if ((input === 'p' || key.pageUp) && page > 0) {
          setPage(page - 1);
          setCursor(0);
        }
        if (input === 'c') {
          setFilters({});
          setLinked(undefined);
          setPage(0);
        }
        if (input === 'l') openLogs();
      } else if (view === 'trace') {
        if (key.upArrow) {
          setSpanCursor(Math.max(0, spanCursor - 1));
          setDetailScroll(0);
        }
        if (key.downArrow) {
          setSpanCursor(Math.min(tree.length - 1, spanCursor + 1));
          setDetailScroll(0);
        }
        if (key.leftArrow || key.rightArrow) {
          setTab((tab + (key.rightArrow ? 1 : tabs.length - 1)) % tabs.length);
          setDetailScroll(0);
        }
        if (key.pageDown) setDetailScroll(value => value + Math.max(1, height - 6));
        if (key.pageUp) setDetailScroll(value => Math.max(0, value - Math.max(1, height - 6)));
        if (input === 'l' && traceId) openLogs(traceId);
      } else {
        if (key.upArrow) setLogCursor(Math.max(0, logCursor - 1));
        if (key.downArrow) setLogCursor(Math.min(logs.length - 1, logCursor + 1));
        if ((input === 'n' || key.pageDown) && logInfo?.hasMore) setLogPage(logPage + 1);
        if ((input === 'p' || key.pageUp) && logPage > 0) setLogPage(logPage - 1);
      }
    },
    { isActive: active && !editing },
  );

  function applyFilters(text: string) {
    const parsed = parseFilters(text);
    if ('error' in parsed) return setFilterError(parsed.error);
    setFilters(parsed.filters);
    setLinked(undefined);
    setPage(0);
    setCursor(0);
    setEditing(false);
    setFilterError('');
  }

  if (setup || !observability) {
    return (
      <Box flexDirection="column" height={height}>
        <StateView state={setup ?? { kind: 'loading', message: 'Finding where this project’s traces are stored…' }} />
        <Text color={theme.muted}>r retry · Esc navigation</Text>
      </Box>
    );
  }
  const handle = observability;
  const scopeText = linked
    ? 'linked conversation · all environments'
    : handle.environment
      ? `environment ${handle.environment.name}`
      : 'all environments';
  const bodyHeight = Math.max(1, height - 3);

  let body: ReactNode;
  let status: string;
  let hints: string;
  if (view === 'trace') {
    const total = timeline?.spans.length ?? 0;
    const orphans = tree.some(item => item.orphan) ? ' · ? parent span not indexed' : '';
    status = `trace ${traceId ?? ''} · ${total} span${total === 1 ? '' : 's'}${orphans}${linked?.traceId ? ' · linked conversation' : ''}`;
    hints = '↑↓ span · ←→ overview/input/output/attributes · PgUp/PgDn scroll · l logs · r refresh · Esc traces';
    body =
      traceState && !timeline ? (
        <StateView state={traceState} />
      ) : (
        <TraceView
          rows={tree}
          cursor={Math.min(spanCursor, Math.max(0, tree.length - 1))}
          detail={detail?.spanId === selected?.span.spanId ? detail : undefined}
          detailState={detailState}
          traceState={traceState}
          tab={tab}
          scroll={detailScroll}
          height={bodyHeight}
          width={width}
          theme={theme}
        />
      );
  } else if (view === 'logs') {
    const pages = logInfo?.total != null ? Math.max(1, Math.ceil(logInfo.total / perPage)) : undefined;
    status = `${logsTrace ? `logs for trace ${logsTrace}` : `logs · ${scopeText}`} · page ${logPage + 1}${pages ? ` of ${pages}` : ''}${logInfo?.total != null ? ` · ${logInfo.total} logs` : ''}`;
    hints = `↑↓ select${logInfo?.hasMore ? ' · n next page' : ''}${logPage > 0 ? ' · p previous page' : ''} · r refresh · Esc back`;
    body = <LogList logs={logs} state={logState} cursor={logCursor} height={bodyHeight} width={width} theme={theme} />;
  } else {
    const described = linked
      ? linked.runId
        ? `run:${linked.runId}`
        : `thread:${linked.threadId}`
      : describeFilters(filters);
    const pages = traces?.total != null ? Math.max(1, Math.ceil(traces.total / perPage)) : undefined;
    status = `${handle.region} region · ${scopeText} · ${described || 'no filters'} · page ${page + 1}${pages ? ` of ${pages}` : ''}${traces?.total != null ? ` · ${traces.total} traces` : ''}`;
    hints = `↑↓ select · Enter open · / filter${traces?.hasMore ? ' · n next page' : ''}${page > 0 ? ' · p previous page' : ''} · l logs · c clear · r refresh · Esc ${linked ? 'all traces' : 'navigation'}`;
    body = (
      <Box flexDirection="column" height={bodyHeight}>
        {editing ? (
          <Box flexDirection="column">
            <Box borderStyle="single" borderLeft={false} borderRight={false} borderColor={theme.accent} paddingX={1}>
              <Text color={theme.accent}>filter › </Text>
              <TextField
                value={draft}
                onChange={setDraft}
                onSubmit={applyFilters}
                focus={active}
                placeholder={filterHelp}
              />
            </Box>
            <Text color={filterError ? theme.error : theme.muted} wrap="truncate-end">
              {filterError || `${filterHelp} · Enter apply · Esc cancel`}
            </Text>
          </Box>
        ) : null}
        <TraceList
          traces={traces?.items ?? []}
          state={listState}
          cursor={cursor}
          height={bodyHeight - (editing ? 4 : 0)}
          width={width}
          theme={theme}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" height={height} width={width}>
      <Text color={theme.muted} wrap="truncate-end">
        {safeText(status)}
      </Text>
      <Box height={bodyHeight} flexDirection="column" overflow="hidden">
        {body}
      </Box>
      <Text wrap="truncate-end">
        {notice ? <Text color={theme.warning}>{notice} · </Text> : null}
        <Text color={theme.muted}>{hints}</Text>
      </Text>
    </Box>
  );
}

function TraceList({
  traces,
  state,
  cursor,
  height,
  width,
  theme,
}: {
  traces: PlatformTraceSummary[];
  state: ViewState | undefined;
  cursor: number;
  height: number;
  width: number;
  theme: Theme;
}) {
  const stale = state && state.kind !== 'loading' && traces.length > 0;
  if (!traces.length) return state ? <StateView state={state} /> : null;
  const rows = Math.max(1, height - 1 - (stale ? 2 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), traces.length - rows));
  const wide = width >= 90;
  const fixed = 2 + 17 + 8 + (wide ? 20 + 13 : 0);
  const nameWidth = Math.max(10, width - fixed - 2);
  return (
    <Box flexDirection="column">
      {stale ? (
        <Text color={theme.error} wrap="truncate-end">
          {`Showing the last loaded traces · refresh failed: ${safeText(state.message)}`}
        </Text>
      ) : null}
      <Text color={theme.muted} wrap="truncate-end">
        {`  ${fit('Name', nameWidth)} ${fit('Entity', 16)} ${fit('Time', 7)}${wide ? ` ${fit('Started (UTC)', 19)} ${fit('Environment', 12)}` : ''}`}
      </Text>
      {traces.slice(start, start + rows).map((trace, index) => {
        const isCursor = start + index === cursor;
        const status = mark(trace.status, theme);
        return (
          <Text
            key={trace.traceId}
            wrap="truncate-end"
            backgroundColor={isCursor ? theme.selectedBackground : undefined}
          >
            <Text color={status.color}>{status.text} </Text>
            <Text color={isCursor ? theme.accent : theme.text} bold={isCursor}>
              {fit(safeText(trace.name || trace.traceId), nameWidth)}
            </Text>
            <Text color={theme.secondary}>
              {' '}
              {fit(safeText(trace.entityName ?? trace.entityId ?? '—'), 16)} {fit(formatDuration(trace.durationMs), 7)}
              {wide ? ` ${fit(formatTime(trace.startedAt), 19)} ${fit(safeText(trace.environment ?? '—'), 12)}` : ''}
            </Text>
          </Text>
        );
      })}
      {state?.kind === 'loading' ? <Text color={theme.muted}>◌ {state.message}</Text> : null}
    </Box>
  );
}

/** One line naming what went wrong, shown near the top so it is visible without scrolling. */
function errorSummary(error: unknown): string {
  const message =
    typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : payloadText(error);
  return message.replace(/\s+/g, ' ').trim();
}

function overview(row: TreeRow, detail: PlatformSpanDetail | undefined): string[] {
  const span = row.span;
  const lines = [
    `Name         ${span.name || span.spanId}`,
    `Type         ${span.spanType || '—'}${span.isEvent ? ' (event)' : ''}`,
    `Status       ${span.status}`,
    ...(span.error != null ? [`Error        ${errorSummary(span.error)}`] : []),
    `Started      ${formatTime(span.startedAt)}`,
    `Ended        ${span.endedAt ? formatTime(span.endedAt) : span.status === 'running' ? 'still running' : '—'}`,
    `Duration     ${span.durationMs === null ? (span.status === 'running' ? 'in progress' : 'unknown') : formatDuration(span.durationMs)}`,
    `Entity       ${[span.entityType, span.entityName ?? span.entityId].filter(Boolean).join(' ') || '—'}`,
    `Span         ${span.spanId}`,
    `Parent       ${span.parentSpanId ? (row.orphan ? `${span.parentSpanId} (not in this trace)` : span.parentSpanId) : 'none (root)'}`,
  ];
  if (detail) {
    lines.push(
      `Run          ${detail.runId ?? '—'}`,
      `Thread       ${detail.threadId ?? '—'}`,
      `Resource     ${detail.resourceId ?? '—'}`,
      `Environment  ${detail.environment ?? 'none (project-wide)'}`,
    );
  }
  if (span.error != null) lines.push('', 'Error details', ...payloadText(span.error).split('\n'));
  return lines.map(line => redactText(safeText(line)));
}

const labelWidth = 13;

/** Wraps a `Label        value` line so continuation lines stay under the value. */
function field(line: string, width: number): string[] {
  if (!/^\S.{11}\s/.test(line) || width <= labelWidth + 8) return wrapLines(line, width);
  const [first = '', ...rest] = wrapLines(line.slice(labelWidth), width - labelWidth);
  return [line.slice(0, labelWidth) + first, ...rest.map(part => ' '.repeat(labelWidth) + part)];
}

function TraceView({
  rows,
  cursor,
  detail,
  detailState,
  traceState,
  tab,
  scroll,
  height,
  width,
  theme,
}: {
  rows: TreeRow[];
  cursor: number;
  detail: PlatformSpanDetail | undefined;
  detailState: ViewState | undefined;
  traceState: ViewState | undefined;
  tab: number;
  scroll: number;
  height: number;
  width: number;
  theme: Theme;
}) {
  const treeWidth = Math.max(24, Math.min(48, Math.floor(width * 0.4)));
  const detailWidth = Math.max(10, width - treeWidth - 3);
  const visibleRows = Math.max(1, height - (traceState ? 2 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(visibleRows / 2), rows.length - visibleRows));
  const row = rows[cursor];
  let lines: string[] = [];
  let note: string | undefined;
  if (row) {
    if (tab === 0) lines = overview(row, detail).flatMap(line => field(line, detailWidth - 1));
    else if (!detail) lines = [];
    else {
      const value =
        tab === 1
          ? detail.input
          : tab === 2
            ? detail.output
            : { attributes: detail.attributes, metadata: detail.metadata };
      const text = tab === 3 && detail.attributes == null && detail.metadata == null ? '' : payloadText(value);
      note =
        'Recorded payload. Credential-like keys, URL credentials and bearer tokens are redacted; other secrets in free text may remain.';
      lines = text ? wrapLines(text, detailWidth - 1) : ['(nothing recorded)'];
    }
  }
  const payloadRows = Math.max(1, height - 2 - (note ? 1 : 0));
  const offset = Math.min(scroll, Math.max(0, lines.length - payloadRows));
  return (
    <Box flexDirection="column" height={height}>
      {traceState ? (
        <Text color={traceState.kind === 'loading' ? theme.muted : theme.error} wrap="truncate-end">
          {traceState.kind === 'loading' ? '◌ ' : 'Refresh failed: '}
          {safeText(traceState.message)}
        </Text>
      ) : null}
      <Box height={traceState ? height - 1 : height}>
        <Box
          flexDirection="column"
          width={treeWidth}
          borderStyle="single"
          borderTop={false}
          borderBottom={false}
          borderLeft={false}
          borderColor={theme.borderMuted}
          paddingRight={1}
          overflow="hidden"
        >
          {rows.slice(start, start + visibleRows).map((item, index) => {
            const isCursor = start + index === cursor;
            const status = mark(item.span.status, theme);
            const indent = '  '.repeat(Math.min(item.depth, 8));
            return (
              <Text
                key={item.span.spanId}
                wrap="truncate-end"
                backgroundColor={isCursor ? theme.selectedBackground : undefined}
              >
                <Text color={theme.muted}>{indent}</Text>
                {item.orphan ? <Text color={theme.warning}>? </Text> : null}
                <Text color={status.color}>{status.text} </Text>
                <Text color={isCursor ? theme.accent : theme.text} bold={isCursor}>
                  {safeText(item.span.name || item.span.spanId)}
                </Text>
                <Text color={theme.muted}> {formatDuration(item.span.durationMs)}</Text>
              </Text>
            );
          })}
        </Box>
        <Box flexDirection="column" width={detailWidth} paddingLeft={1} overflow="hidden">
          <Text wrap="truncate-end">
            {tabs.map((label, index) => (
              <Text key={label} color={index === tab ? theme.accent : theme.muted} bold={index === tab}>
                {index === tab ? `[${label}]` : ` ${label} `}{' '}
              </Text>
            ))}
          </Text>
          {note ? (
            <Text color={theme.warning} wrap="truncate-end">
              {note}
            </Text>
          ) : null}
          {tab !== 0 && !detail && detailState ? (
            <StateView state={detailState} />
          ) : (
            lines.slice(offset, offset + payloadRows).map((line, index) => (
              <Text key={offset + index} color={theme.secondary} wrap="truncate-end">
                {line || ' '}
              </Text>
            ))
          )}
          {tab === 0 && detailState && detailState.kind !== 'loading' ? (
            <Text color={theme.error} wrap="truncate-end">
              {`Span details unavailable: ${safeText(detailState.message)}`}
            </Text>
          ) : null}
        </Box>
      </Box>
    </Box>
  );
}

const levelColor = (level: string, theme: Theme) =>
  level === 'error' || level === 'fatal' ? theme.error : level === 'warn' ? theme.warning : theme.secondary;

function LogList({
  logs,
  state,
  cursor,
  height,
  width,
  theme,
}: {
  logs: PlatformLogRecord[];
  state: ViewState | undefined;
  cursor: number;
  height: number;
  width: number;
  theme: Theme;
}) {
  if (!logs.length) return state ? <StateView state={state} /> : null;
  const selected = logs[cursor];
  const message = selected ? wrapLines(redactText(safeText(selected.message)), width - 2).slice(0, 4) : [];
  const rows = Math.max(1, height - message.length - 2 - (state ? 1 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), logs.length - rows));
  return (
    <Box flexDirection="column">
      {state ? (
        <Text color={state.kind === 'loading' ? theme.muted : theme.error} wrap="truncate-end">
          {state.kind === 'loading' ? `◌ ${state.message}` : `Refresh failed: ${safeText(state.message)}`}
        </Text>
      ) : null}
      {logs.slice(start, start + rows).map((log, index) => {
        const isCursor = start + index === cursor;
        return (
          <Text
            key={log.logId ?? `${log.timestamp}-${start + index}`}
            wrap="truncate-end"
            backgroundColor={isCursor ? theme.selectedBackground : undefined}
          >
            <Text color={theme.muted}>{formatTime(log.timestamp)} </Text>
            <Text color={levelColor(log.level, theme)}>{fit(log.level.toUpperCase(), 5)} </Text>
            <Text color={isCursor ? theme.accent : theme.text}>
              {redactText(safeText(log.message.replace(/\s+/g, ' ')))}
            </Text>
          </Text>
        );
      })}
      {selected ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted} wrap="truncate-end">
            {safeText(
              [
                selected.entityName,
                selected.environment ?? 'no environment',
                selected.traceId && `trace ${selected.traceId}`,
              ]
                .filter(Boolean)
                .join(' · '),
            )}
          </Text>
          {message.map((line, index) => (
            <Text key={index} color={theme.secondary} wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
