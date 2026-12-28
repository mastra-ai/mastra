import { visibleWidth } from '@earendil-works/pi-tui';
import type {
  ListPlatformTracesInput,
  MastraProject,
  PlatformEnvironment,
  PlatformLogLevel,
  PlatformLogRecord,
  PlatformObservability,
  PlatformObservabilityPage,
  PlatformScoreRecord,
  PlatformSpanDetail,
  PlatformSpanSummary,
  PlatformTraceStatus,
  PlatformTraceSummary,
  PlatformTraceTimeline,
} from '@mastra/platform';
import { PlatformObservabilitySetupError } from '@mastra/platform';
import { colorFor, hbar, meter, waterfall as waterfallCells } from '../components/charts.js';
import { errorState, stateView } from '../components/chrome.js';
import type { ViewState } from '../components/chrome.js';
import { chipAt, environmentChips } from '../components/environment-chips.js';
import type { EnvironmentChip } from '../components/environment-chips.js';
import { isKey } from '../components/keys.js';
import { Screen } from '../components/screen.js';
import type { Env } from '../components/screen.js';
import { block, columns, fitLine, paint, rule, withBackground } from '../components/style.js';
import { TextField } from '../components/text-field.js';
import { describeError, redactText, safeText } from '../conversation.js';
import { fit, formatDuration, formatTime, payloadText, wrapLines } from '../format.js';
import type { ObservabilityView, TraceLink, WorkspaceScope } from '../navigation.js';
import type { Theme } from '../theme.js';
import {
  durationBar,
  kindLegend,
  levelColor,
  logPanel,
  scorePanel,
  spanColor,
  spanPlacement,
  timeAxis,
  timeSplit,
  traceBounds,
  tracePulse,
  traceRibbon,
  unitScale,
} from './observability-charts.js';
import type { TraceBounds } from './observability-charts.js';

type Filters = Omit<ListPlatformTracesInput, 'page' | 'perPage' | 'signal' | 'allEnvironments'>;
type Mode = 'list' | 'trace' | 'logs' | 'scores';

const perPage = 25;
/** The levels `v` steps through after all levels, most useful first. */
/** Levels whose absence is good news. */
const troubling = new Set<string>(['warn', 'error', 'fatal']);

const levelCycle: PlatformLogLevel[] = ['error', 'warn', 'info', 'debug', 'fatal'];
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
      message: `${message}. This Platform API has no default; set MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS to a JSON map of region to query URL, such as {"us":"https://…","eu":"https://…"}, then restart or Ctrl+R. Nothing was sent to another region.`,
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

/** A failed trace the person asked Operator to diagnose. */
export interface DiagnoseTrace {
  traceId: string;
}

/**
 * Traces with their span trees and payload tabs, logs and scores, for the project's observability
 * region. The rail opens it on one of the three lists; logs and scores open the trace they belong to.
 */
export class Traces extends Screen {
  /** Ctrl+R reloads only while this section is on screen. */
  visible = false;
  /** The list the rail opened; Esc from it goes back to navigation. */
  #root: ObservabilityView = 'traces';
  /** The list an open trace was reached from, which Esc returns to. */
  #traceFrom: Mode = 'list';
  #scope: WorkspaceScope;
  #link?: TraceLink;

  #observability?: PlatformObservability;
  #setup?: ViewState;
  #setupAttempt = 0;
  #reload = 0;
  #mode: Mode = 'list';
  #notice = '';

  #filters: Filters = {};
  #linked?: TraceLink;
  #page = 0;
  #traces?: PlatformObservabilityPage<PlatformTraceSummary>;
  #listState?: ViewState;
  #cursor = 0;
  #loadedList = '';
  #editing = false;
  #filterError = '';
  readonly #filterField: TextField;

  #traceId?: string;
  #timeline?: PlatformTraceTimeline;
  #traceState?: ViewState;
  #spanCursor = 0;
  #detail?: PlatformSpanDetail;
  #detailState?: ViewState;
  #tab = 0;
  #detailScroll = 0;
  #height = 1;
  /** Where the last render put the visible trace or span rows, so clicks can land on them. */
  #listLayout?: { kind: 'traces' | 'spans'; top: number; start: number; count: number; listWidth: number };

  #logsTrace?: string;
  #logPage = 0;
  #logs: PlatformLogRecord[] = [];
  #logInfo?: PlatformObservabilityPage<PlatformLogRecord>;
  #logState?: ViewState;
  #logCursor = 0;

  #scoresTrace?: string;
  #scorePage = 0;
  #scores: PlatformScoreRecord[] = [];
  #scoreInfo?: PlatformObservabilityPage<PlatformScoreRecord>;
  #scoreState?: ViewState;
  #scoreCursor = 0;
  /** Charts over the lists; `g` hides them for more rows. */
  #graphs = true;
  /** The span tree as a full-width waterfall, without the detail pane; `w` toggles it. */
  #waterfall = false;
  /** The one log level shown, or every level; `v` steps through them. */
  #logLevel?: PlatformLogLevel;
  /** Where the last render drew `f diagnose`, so a click on it diagnoses too. */
  #diagnoseAt?: { row: number; start: number; end: number };
  #environments: PlatformEnvironment[] = [];
  /** Where the last render put the environment chips on the status line. */
  #chips: EnvironmentChip[] = [];

  constructor(
    env: Env,
    private readonly project: MastraProject,
    scope: WorkspaceScope,
    private readonly onDiagnose?: (trace: DiagnoseTrace) => void,
    /** Changes the workspace's environment, as the environment chips do. */
    private readonly onScope?: (scope: WorkspaceScope) => void,
  ) {
    super(env);
    this.#scope = scope;
    this.#filterField = new TextField({ placeholder: filterHelp, onSubmit: text => this.#applyFilters(text) });
    this.changed();
  }

  set scope(scope: WorkspaceScope) {
    // Another environment's lists start over: the page and row reached here may not exist there.
    if (scope.environmentId !== this.#scope.environmentId) {
      this.#page = this.#logPage = this.#scorePage = 0;
      this.#cursor = this.#logCursor = this.#scoreCursor = 0;
    }
    this.#scope = scope;
    this.changed();
  }

  /** The project's environments, offered as chips over the project-wide lists. */
  set environments(environments: PlatformEnvironment[]) {
    this.#environments = environments;
    this.env.invalidate();
  }

  /** `e` moves to the next environment, then back to all, so filtering never needs Ctrl+K. */
  #nextEnvironment() {
    const environments = this.#environments;
    if (!environments.length || !this.onScope) return;
    const index = environments.findIndex(item => item.id === this.#scope.environmentId);
    const next = environments[index + 1];
    this.onScope(next ? { environmentId: next.id, environmentName: next.name } : {});
  }

  /** Whether the list on screen is filtered by the workspace environment, so the chips apply to it. */
  #chipsApply(): boolean {
    if (this.#linked || !this.#environments.length || !this.onScope) return false;
    return (
      this.#mode === 'list' ||
      (this.#mode === 'logs' && !this.#logsTrace) ||
      (this.#mode === 'scores' && !this.#scoresTrace)
    );
  }

  /** The list the rail highlights. */
  get view(): ObservabilityView {
    return this.#root;
  }

  /** Opens the traces, logs or scores list, unless it is already the one open. */
  show(view: ObservabilityView) {
    if (view === this.#root) return;
    this.#root = view;
    this.#editing = false;
    if (view === 'logs') this.#openLogs();
    else if (view === 'scores') this.#openScores();
    else this.#mode = 'list';
    this.changed();
  }

  /** A conversation asks for its trace; each request has a new id, so asking again re-opens it. */
  set link(link: TraceLink | undefined) {
    this.#link = link;
    this.changed();
  }

  protected override onRefresh(): void {
    if (this.visible) this.#retry();
  }

  #retry() {
    this.#notice = '';
    if (this.#observability) this.#reload++;
    else this.#setupAttempt++;
  }

  #tree(): TreeRow[] {
    return this.#timeline ? spanTree(this.#timeline.spans) : [];
  }

  #selected(tree = this.#tree()): TreeRow | undefined {
    return tree[Math.min(this.#spanCursor, Math.max(0, tree.length - 1))];
  }

  protected override effects(): void {
    // The environment only filters results; the SDK always queries the project's own region.
    this.effect('observability', [this.#scope.environmentId, this.#setupAttempt], () => {
      const controller = new AbortController();
      this.#observability = undefined;
      this.#setup = { kind: 'loading', message: 'Finding where this project’s traces are stored…' };
      this.project
        .getObservability({ environmentId: this.#scope.environmentId, signal: controller.signal })
        .then(handle => {
          if (controller.signal.aborted) return;
          this.#observability = handle;
          this.#setup = undefined;
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.#setup = setupState(error);
          this.changed();
        });
      return () => controller.abort();
    });

    this.effect('link', [this.#link], () => {
      const link = this.#link;
      if (!link) return;
      this.#linked = link;
      this.#root = 'traces';
      this.#page = 0;
      this.#cursor = 0;
      this.#editing = false;
      if (link.traceId) this.#openTrace(link.traceId, 'list');
      else this.#mode = 'list';
    });

    const observability = this.#observability;
    const linked = this.#linked;
    // Trace list (or the lookup for a linked conversation without a trace ID).
    this.effect('list', [observability, this.#filters, this.#page, linked, this.#reload], () => {
      if (!observability || linked?.traceId) return;
      const controller = new AbortController();
      const filters = this.#filters;
      const page = this.#page;
      const query = linked
        ? { ...(linked.runId ? { runId: linked.runId } : { threadId: linked.threadId }), allEnvironments: true }
        : filters;
      const key = JSON.stringify([observability.environment?.id, query, page]);
      if (key !== this.#loadedList) this.#traces = undefined;
      this.#listState = { kind: 'loading', message: 'Loading traces…' };
      observability
        .listTraces({ ...query, page, perPage, signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          this.#loadedList = key;
          this.#traces = result;
          this.#cursor = Math.min(this.#cursor, Math.max(0, result.items.length - 1));
          if (linked && result.items.length === 0) {
            this.#listState = {
              kind: 'pending',
              message: `No trace is indexed for this thread’s ${linked.runId ? 'latest run' : 'runs'} yet. Indexing can take a minute; Ctrl+R checks again.`,
            };
          } else if (linked && result.items.length === 1 && page === 0 && !result.hasMore) {
            this.#listState = undefined;
            this.#openTrace(result.items[0]!.traceId, 'list');
          } else if (result.items.length === 0) {
            this.#listState = {
              kind: 'empty',
              good: filters.status === 'error',
              message: describeFilters(filters)
                ? filters.status === 'error'
                  ? 'No failed traces match these filters. Nothing is on fire.'
                  : 'No traces match these filters.'
                : observability.environment
                  ? `No traces recorded in ${observability.environment.name}.`
                  : 'No traces recorded in this project.',
            };
          } else this.#listState = undefined;
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.#listState = errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });

    const traceId = this.#traceId;
    // Timeline: light spans only. Payloads load for the selected span.
    this.effect('timeline', [observability, traceId, this.#reload], () => {
      if (!observability || !traceId) return;
      const controller = new AbortController();
      if (this.#timeline?.traceId !== traceId) this.#timeline = undefined;
      this.#traceState = { kind: 'loading', message: `Loading trace ${traceId}…` };
      observability
        .getTrace(traceId, { signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          this.#timeline = result;
          this.#traceState = result.spans.length
            ? undefined
            : { kind: 'pending', message: `Trace ${traceId} has no spans yet. Ctrl+R checks again.` };
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.#traceState =
            statusOf(error) === 404
              ? {
                  kind: 'pending',
                  message: `Trace ${traceId} is not indexed yet. Indexing can take a minute; Ctrl+R checks again.`,
                }
              : errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });

    const spanId =
      this.#mode === 'trace' && this.#timeline?.traceId === traceId ? this.#selected()?.span.spanId : undefined;
    this.effect('detail', [observability, traceId, spanId, this.#reload], () => {
      if (!observability || !traceId || !spanId) return;
      const controller = new AbortController();
      if (this.#detail?.spanId !== spanId || this.#detail.traceId !== traceId) this.#detail = undefined;
      this.#detailState = { kind: 'loading', message: 'Loading span…' };
      observability
        .getSpan(traceId, spanId, { signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          this.#detail = result;
          this.#detailState = undefined;
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.#detailState = errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });

    this.effect(
      'logs',
      [observability, this.#mode, this.#logsTrace, this.#logPage, this.#logLevel, this.#reload],
      () => {
        if (!observability || this.#mode !== 'logs') return;
        const controller = new AbortController();
        const logsTrace = this.#logsTrace;
        this.#logState = { kind: 'loading', message: 'Loading logs…' };
        // A trace's logs are exact by trace ID, like the trace itself; scope logs keep the environment filter.
        observability
          .listLogs({
            ...(logsTrace ? { traceId: logsTrace, allEnvironments: true } : {}),
            ...(this.#logLevel ? { level: this.#logLevel } : {}),
            page: this.#logPage,
            perPage,
            signal: controller.signal,
          })
          .then(result => {
            if (controller.signal.aborted) return;
            this.#logs = result.items;
            this.#logInfo = result;
            this.#logCursor = Math.min(this.#logCursor, Math.max(0, result.items.length - 1));
            this.#logState = result.items.length
              ? undefined
              : {
                  kind: 'empty',
                  message: this.#logLevel
                    ? `No ${this.#logLevel} logs recorded for this selection${troubling.has(this.#logLevel) ? ', all quiet' : ''}; v shows another level.`
                    : 'No logs recorded for this selection.',
                  good: Boolean(this.#logLevel && troubling.has(this.#logLevel)),
                };
            this.changed();
          })
          .catch(error => {
            if (controller.signal.aborted) return;
            this.#logState = errorState(error);
            this.changed();
          });
        return () => controller.abort();
      },
    );

    this.effect('scores', [observability, this.#mode, this.#scoresTrace, this.#scorePage, this.#reload], () => {
      if (!observability || this.#mode !== 'scores') return;
      const controller = new AbortController();
      const scoresTrace = this.#scoresTrace;
      this.#scoreState = { kind: 'loading', message: 'Loading scores…' };
      // Like logs: a trace's scores are exact by trace ID; project scores keep the environment filter.
      observability
        .listScores({
          ...(scoresTrace ? { traceId: scoresTrace, allEnvironments: true } : {}),
          page: this.#scorePage,
          perPage,
          signal: controller.signal,
        })
        .then(result => {
          if (controller.signal.aborted) return;
          this.#scores = result.items;
          this.#scoreInfo = result;
          this.#scoreCursor = Math.min(this.#scoreCursor, Math.max(0, result.items.length - 1));
          this.#scoreState = result.items.length
            ? undefined
            : {
                kind: 'empty',
                message: scoresTrace
                  ? 'No scores recorded for this trace.'
                  : 'No scores recorded yet. Scorers attached to agents and workflows record them as runs finish.',
              };
          this.changed();
        })
        .catch(error => {
          if (controller.signal.aborted) return;
          this.#scoreState = errorState(error);
          this.changed();
        });
      return () => controller.abort();
    });
  }

  #openTrace(id: string, from: Mode) {
    this.#traceFrom = from;
    this.#traceId = id;
    this.#spanCursor = 0;
    this.#tab = 0;
    this.#detailScroll = 0;
    this.#mode = 'trace';
  }

  #openLogs(trace?: string) {
    this.#logsTrace = trace;
    this.#logPage = 0;
    this.#logCursor = 0;
    this.#logs = [];
    this.#mode = 'logs';
  }

  #openScores(trace?: string) {
    this.#scoresTrace = trace;
    this.#scorePage = 0;
    this.#scoreCursor = 0;
    this.#scores = [];
    this.#mode = 'scores';
  }

  /** Esc from a log or score list: a trace's list returns to the trace, the rail's list to navigation. */
  #leaveList(trace: string | undefined, view: ObservabilityView): boolean {
    if (trace) this.#mode = 'trace';
    else if (this.#root === view) return false;
    else this.#mode = 'list';
    return true;
  }

  /** Esc from a trace returns to the list it was opened from, at that list's own scope. */
  #leaveTrace() {
    const from = this.#traceFrom;
    if (from === 'logs') this.#logsTrace = undefined;
    if (from === 'scores') this.#scoresTrace = undefined;
    this.#mode = from === 'trace' ? 'list' : from;
    if (this.#linked?.traceId) this.#linked = undefined;
  }

  #applyFilters(text: string) {
    const parsed = parseFilters(text);
    if ('error' in parsed) {
      this.#filterError = parsed.error;
      return;
    }
    this.#filters = parsed.filters;
    this.#linked = undefined;
    this.#page = 0;
    this.#cursor = 0;
    this.#editing = false;
    this.#filterError = '';
  }

  handleKey(data: string): boolean {
    // A notice is read once; the next key gives the line back to the hints.
    const noticed = Boolean(this.#notice);
    this.#notice = '';
    const consumed = this.#key(data);
    if (consumed || noticed) this.changed();
    return consumed;
  }

  /** The failed trace under the cursor (list) or on screen (trace), which `f` hands to Operator. */
  #failed(): DiagnoseTrace | undefined {
    if (!this.onDiagnose || this.#editing) return undefined;
    if (this.#mode === 'list') {
      const item = this.#traces?.items[this.#cursor];
      return item?.status === 'error' ? { traceId: item.traceId } : undefined;
    }
    if (this.#mode !== 'trace' || !this.#traceId || !this.#timeline) return undefined;
    const spans = this.#timeline.spans;
    return spans.some(span => span.status === 'error') ? { traceId: this.#traceId } : undefined;
  }

  /** A click selects the trace or span under it; a second click on the selected trace opens it. */
  click(row: number, col: number): boolean {
    if (this.#editing) return false;
    if (row === 0 && this.#chips.length) {
      const chip = chipAt(this.#chips, col);
      if (!chip || !this.onScope) return false;
      const environment = chip.environment;
      if (environment?.id === this.#scope.environmentId) return true;
      this.onScope(environment ? { environmentId: environment.id, environmentName: environment.name } : {});
      return true;
    }
    const diagnose = this.#diagnoseAt;
    if (diagnose && row === diagnose.row && col >= diagnose.start && col < diagnose.end) {
      return this.handleKey('f');
    }
    const layout = this.#listLayout;
    if (!layout || col >= layout.listWidth) return false;
    if (row < layout.top || row >= layout.top + layout.count) return false;
    const index = layout.start + (row - layout.top);
    if (layout.kind === 'spans') {
      this.#spanCursor = index;
      this.#detailScroll = 0;
    } else if (index === this.#cursor) return this.handleKey('\r');
    else this.#cursor = index;
    this.changed();
    return true;
  }

  /** The wheel moves the selection over lists and the span tree, and scrolls the span detail. */
  wheel(direction: 1 | -1, _row: number, col: number): boolean {
    if (this.#editing) return false;
    if (this.#mode === 'trace' && (!this.#listLayout || col >= this.#listLayout.listWidth)) {
      this.#detailScroll = Math.max(0, this.#detailScroll + direction * 3);
      this.changed();
      return true;
    }
    return this.handleKey(direction === 1 ? '\x1b[B' : '\x1b[A');
  }

  #key(data: string): boolean {
    if (isKey(data, 'escape')) {
      if (this.#editing) {
        this.#editing = false;
        this.#filterError = '';
      } else if (this.#mode === 'logs') return this.#leaveList(this.#logsTrace, 'logs');
      else if (this.#mode === 'scores') return this.#leaveList(this.#scoresTrace, 'scores');
      else if (this.#mode === 'trace') this.#leaveTrace();
      else if (this.#linked) this.#linked = undefined;
      else return false;
      return true;
    }
    if (this.#editing) return this.#filterField.handleKey(data);
    if (data === 'r') return (this.#retry(), true);
    if (data === 'e' && this.#chipsApply()) return (this.#nextEnvironment(), true);
    if (data === 'g' && this.#mode !== 'trace') return ((this.#graphs = !this.#graphs), true);
    if (data === 'w' && this.#mode === 'trace') {
      this.#waterfall = !this.#waterfall;
      this.#detailScroll = 0;
      return true;
    }
    if (data === 'v' && this.#mode === 'logs') {
      const cycle = [undefined, ...levelCycle];
      this.#logLevel = cycle[(cycle.indexOf(this.#logLevel) + 1) % cycle.length];
      this.#logPage = 0;
      this.#logCursor = 0;
      return true;
    }
    if (data === 'f' && (this.#mode === 'list' || this.#mode === 'trace')) {
      const failed = this.#failed();
      if (failed) this.onDiagnose!(failed);
      else
        this.#notice =
          this.#mode === 'list' ? 'Only a failed trace (✕) can be diagnosed.' : 'This trace has no failed span.';
      return true;
    }
    const nextPage = data === 'n' || isKey(data, 'pageDown');
    const previousPage = data === 'p' || isKey(data, 'pageUp');
    if (this.#mode === 'list') {
      const items = this.#traces?.items ?? [];
      if (isKey(data, 'up')) this.#cursor = Math.max(0, this.#cursor - 1);
      else if (isKey(data, 'down')) this.#cursor = Math.max(0, Math.min(items.length - 1, this.#cursor + 1));
      else if (isKey(data, 'enter')) {
        const item = items[this.#cursor];
        if (item) this.#openTrace(item.traceId, 'list');
      } else if (data === '/') {
        this.#filterField.value = describeFilters(this.#filters);
        this.#filterError = '';
        this.#editing = true;
      } else if (nextPage) {
        if (this.#traces?.hasMore) {
          this.#page++;
          this.#cursor = 0;
        }
      } else if (previousPage) {
        if (this.#page > 0) {
          this.#page--;
          this.#cursor = 0;
        }
      } else if (data === 'c') {
        this.#filters = {};
        this.#linked = undefined;
        this.#page = 0;
      } else if (data === 'l') this.#openLogs();
      else if (data === 's') this.#openScores();
      else return false;
      return true;
    }
    if (this.#mode === 'trace') {
      const tree = this.#tree();
      const step = Math.max(1, this.#height - 6);
      if (isKey(data, 'up')) {
        this.#spanCursor = Math.max(0, this.#spanCursor - 1);
        this.#detailScroll = 0;
      } else if (isKey(data, 'down')) {
        this.#spanCursor = Math.max(0, Math.min(tree.length - 1, this.#spanCursor + 1));
        this.#detailScroll = 0;
      } else if (isKey(data, 'left') || isKey(data, 'right')) {
        this.#tab = (this.#tab + (isKey(data, 'right') ? 1 : tabs.length - 1)) % tabs.length;
        this.#detailScroll = 0;
      } else if (isKey(data, 'pageDown')) this.#detailScroll += step;
      else if (isKey(data, 'pageUp')) this.#detailScroll = Math.max(0, this.#detailScroll - step);
      else if (data === 'l') {
        if (this.#traceId) this.#openLogs(this.#traceId);
      } else if (data === 's') {
        if (this.#traceId) this.#openScores(this.#traceId);
      } else return false;
      return true;
    }
    if (this.#mode === 'scores') {
      if (isKey(data, 'up')) this.#scoreCursor = Math.max(0, this.#scoreCursor - 1);
      else if (isKey(data, 'down'))
        this.#scoreCursor = Math.max(0, Math.min(this.#scores.length - 1, this.#scoreCursor + 1));
      else if (isKey(data, 'enter')) this.#openRowTrace(this.#scores[this.#scoreCursor]?.traceId, this.#scoresTrace);
      else if (nextPage) {
        if (this.#scoreInfo?.hasMore) this.#scorePage++;
      } else if (previousPage) {
        if (this.#scorePage > 0) this.#scorePage--;
      } else return false;
      return true;
    }
    if (isKey(data, 'up')) this.#logCursor = Math.max(0, this.#logCursor - 1);
    else if (isKey(data, 'down')) this.#logCursor = Math.max(0, Math.min(this.#logs.length - 1, this.#logCursor + 1));
    else if (isKey(data, 'enter')) this.#openRowTrace(this.#logs[this.#logCursor]?.traceId, this.#logsTrace);
    else if (nextPage) {
      if (this.#logInfo?.hasMore) this.#logPage++;
    } else if (previousPage) {
      if (this.#logPage > 0) this.#logPage--;
    } else return false;
    return true;
  }

  /** Enter on a log or score opens its trace; inside a trace's own list it returns to that trace. */
  #openRowTrace(traceId: string | null | undefined, listTrace: string | undefined) {
    if (listTrace) this.#mode = 'trace';
    else if (traceId) this.#openTrace(traceId, this.#mode);
    else this.#notice = 'This row has no trace.';
  }

  render(width: number, height: number, focused: boolean): string[] {
    const { theme } = this.env;
    this.#height = height;
    const observability = this.#observability;
    if (this.#setup || !observability) {
      return block(
        [
          ...stateView(
            theme,
            width,
            this.#setup ?? { kind: 'loading', message: 'Finding where this project’s traces are stored…' },
          ),
          paint('Ctrl+R retry · Esc navigation', { color: theme.muted }),
        ],
        height,
      );
    }
    const linked = this.#linked;
    const scopeText = linked
      ? 'this thread · all environments'
      : observability.environment
        ? `environment ${observability.environment.name}`
        : 'all environments';
    const chips = this.#chipsApply();
    // The chips get their own row above the status line, which then needn't name the environment.
    const scope = chips ? '' : ` · ${scopeText}`;
    const top = chips ? 1 : 0;
    const bodyHeight = Math.max(1, height - 3 - top);
    let body: string[];
    let status: string;
    let hints: string;
    this.#listLayout = undefined;
    if (this.#mode === 'trace') {
      const tree = this.#tree();
      const total = this.#timeline?.spans.length ?? 0;
      const orphans = tree.some(item => item.orphan) ? ' · ? parent span not indexed' : '';
      status = `trace ${this.#traceId ?? ''} · ${total} span${total === 1 ? '' : 's'}${orphans}${linked?.traceId ? ' · from this thread' : ''}`;
      const back = this.#traceFrom === 'logs' ? 'logs' : this.#traceFrom === 'scores' ? 'scores' : 'traces';
      hints = this.#waterfall
        ? `↑↓ span · w details · l logs · s scores · Esc ${back}`
        : `↑↓ span · ←→ overview/input/output/attributes · w waterfall · PgUp/PgDn scroll · l logs · s scores · Esc ${back}`;
      const selected = this.#selected(tree);
      const spans = this.#timeline?.spans ?? [];
      const bounds = traceBounds(spans);
      const ribbon = spans.length ? [traceRibbon(spans, bounds, width, theme)] : [];
      const geometry = traceGeometry(width, this.#waterfall);
      if (this.#timeline && tree.length) {
        // Mirrors traceView's geometry so a click lands on the span drawn under it.
        const above = (this.#traceState ? 1 : 0) + (geometry.axis ? 1 : 0);
        const visibleRows = Math.max(1, bodyHeight - ribbon.length - above);
        const start = Math.max(0, Math.min(this.#spanCursor - Math.floor(visibleRows / 2), tree.length - visibleRows));
        this.#listLayout = {
          kind: 'spans',
          top: top + 1 + ribbon.length + above,
          start,
          count: Math.max(0, Math.min(visibleRows, tree.length - start)),
          listWidth: geometry.treeWidth,
        };
      }
      body =
        this.#traceState && !this.#timeline
          ? stateView(theme, width, this.#traceState)
          : [
              ...ribbon,
              ...traceView({
                rows: tree,
                bounds,
                geometry,
                cursor: Math.min(this.#spanCursor, Math.max(0, tree.length - 1)),
                detail: this.#detail?.spanId === selected?.span.spanId ? this.#detail : undefined,
                detailState: this.#detailState,
                traceState: this.#traceState,
                tab: this.#tab,
                scroll: this.#detailScroll,
                height: bodyHeight - ribbon.length,
                width,
                theme,
              }),
            ];
    } else if (this.#mode === 'logs') {
      const info = this.#logInfo;
      const pages = info?.total != null ? Math.max(1, Math.ceil(info.total / perPage)) : undefined;
      const level = this.#logLevel ? ` · level:${this.#logLevel}` : '';
      status = `${this.#logsTrace ? `logs for trace ${this.#logsTrace}` : `logs${scope}`}${level} · page ${this.#logPage + 1}${pages ? ` of ${pages}` : ''}${info?.total != null ? ` · ${info.total} logs` : ''}`;
      const open = this.#logsTrace
        ? ' · Enter back to trace'
        : this.#logs[this.#logCursor]?.traceId
          ? ' · Enter open trace'
          : '';
      hints = `↑↓ select${open}${info?.hasMore ? ' · n next page' : ''}${this.#logPage > 0 ? ' · p previous page' : ''} · v level · g graphs · Esc ${this.#logsTrace ? 'trace' : this.#root === 'logs' ? 'navigation' : 'traces'}`;
      const panel = this.#graphs && bodyHeight >= 16 ? logPanel(this.#logs, width, theme, Boolean(this.#logLevel)) : [];
      body = [
        ...panel,
        ...(panel.length ? [''] : []),
        ...logList(
          this.#logs,
          this.#logState,
          this.#logCursor,
          bodyHeight - panel.length - (panel.length ? 1 : 0),
          width,
          theme,
        ),
      ];
    } else if (this.#mode === 'scores') {
      const info = this.#scoreInfo;
      const pages = info?.total != null ? Math.max(1, Math.ceil(info.total / perPage)) : undefined;
      status = `${this.#scoresTrace ? `scores for trace ${this.#scoresTrace}` : `scores${scope}`} · page ${this.#scorePage + 1}${pages ? ` of ${pages}` : ''}${info?.total != null ? ` · ${info.total} scores` : ''}`;
      const open = this.#scoresTrace
        ? ' · Enter back to trace'
        : this.#scores[this.#scoreCursor]?.traceId
          ? ' · Enter open trace'
          : '';
      hints = `↑↓ select${open}${info?.hasMore ? ' · n next page' : ''}${this.#scorePage > 0 ? ' · p previous page' : ''} · g graphs · Esc ${this.#scoresTrace ? 'trace' : this.#root === 'scores' ? 'navigation' : 'traces'}`;
      const panel =
        this.#graphs && bodyHeight >= 16 ? scorePanel(this.#scores, width, theme, Math.min(4, bodyHeight - 14)) : [];
      body = [
        ...panel,
        ...(panel.length ? [''] : []),
        ...scoreList(
          this.#scores,
          this.#scoreState,
          this.#scoreCursor,
          bodyHeight - panel.length - (panel.length ? 1 : 0),
          width,
          theme,
        ),
      ];
    } else {
      const traces = this.#traces;
      const described = linked
        ? linked.runId
          ? `run:${linked.runId}`
          : `thread:${linked.threadId}`
        : describeFilters(this.#filters);
      const pages = traces?.total != null ? Math.max(1, Math.ceil(traces.total / perPage)) : undefined;
      status = `${observability.region} region${scope} · ${described || 'no filters'} · page ${this.#page + 1}${pages ? ` of ${pages}` : ''}${traces?.total != null ? ` · ${traces.total} traces` : ''}`;
      hints = `↑↓ select · Enter open · / filter${traces?.hasMore ? ' · n next page' : ''}${this.#page > 0 ? ' · p previous page' : ''} · l logs · s scores · g graphs · c clear · Esc ${linked ? 'all traces' : 'navigation'}`;
      const editor = this.#editing
        ? [
            rule(width, theme.accent),
            ` ${paint('filter › ', { color: theme.accent })}${this.#filterField.render(width - 11, focused, theme)}`,
            rule(width, theme.accent),
            fitLine(
              paint(this.#filterError || `${filterHelp} · Enter apply · Esc cancel`, {
                color: this.#filterError ? theme.error : theme.muted,
              }),
              width,
            ),
          ]
        : [];
      const items = traces?.items ?? [];
      const pulse = this.#graphs && bodyHeight - editor.length >= 20 ? tracePulse(items, width, theme) : [];
      const above = [...editor, ...pulse, ...(pulse.length ? [''] : [])];
      body = [...above, ...traceList(items, this.#listState, this.#cursor, bodyHeight - above.length, width, theme)];
      if (items.length) {
        // Mirrors traceList's geometry: an optional stale line, then the header, then the rows.
        const stale = this.#listState && this.#listState.kind !== 'loading' ? 1 : 0;
        const visibleRows = Math.max(1, bodyHeight - above.length - 1 - (stale ? 2 : 0));
        const start = Math.max(0, Math.min(this.#cursor - Math.floor(visibleRows / 2), items.length - visibleRows));
        this.#listLayout = {
          kind: 'traces',
          top: top + 1 + above.length + stale + 1,
          start,
          count: Math.max(0, Math.min(visibleRows, items.length - start)),
          listWidth: width,
        };
      }
    }
    // A failed trace offers Operator's diagnosis first, where the eye lands.
    const diagnose = this.#failed() ? 'f diagnose' : '';
    const notice = this.#notice ? `${this.#notice} · ` : '';
    this.#diagnoseAt = diagnose
      ? { row: top + 1 + bodyHeight, start: visibleWidth(notice), end: visibleWidth(notice) + diagnose.length }
      : undefined;
    const chipLine = chips
      ? environmentChips(theme, width, this.#environments, this.#scope.environmentId, { all: true })
      : undefined;
    this.#chips = chipLine?.chips ?? [];
    return [
      ...(chipLine ? [chipLine.line] : []),
      fitLine(paint(safeText(status), { color: theme.muted }), width),
      ...block(body, bodyHeight).map(line => fitLine(line, width)),
      fitLine(
        (notice ? paint(notice, { color: theme.warning }) : '') +
          (diagnose
            ? paint(diagnose, { color: theme.accent, bold: true }) + paint(' · ', { color: theme.muted })
            : '') +
          paint(hints, { color: theme.muted }),
        width,
      ),
    ];
  }
}

function traceList(
  traces: PlatformTraceSummary[],
  state: ViewState | undefined,
  cursor: number,
  height: number,
  width: number,
  theme: Theme,
): string[] {
  const stale = state && state.kind !== 'loading' && traces.length > 0;
  if (!traces.length) return state ? stateView(theme, width, state) : [];
  const rows = Math.max(1, height - 1 - (stale ? 2 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), traces.length - rows));
  const wide = width >= 90;
  const barWidth = wide ? 8 : 0;
  const fixed = 2 + 17 + 8 + (barWidth ? barWidth + 1 : 0) + (wide ? 20 + 13 : 0);
  const slowest = Math.max(0, ...traces.map(trace => trace.durationMs ?? 0));
  const nameWidth = Math.max(10, width - fixed - 2);
  const lines: string[] = [];
  if (stale)
    lines.push(
      fitLine(
        paint(`Showing the last loaded traces · refresh failed: ${safeText(state.message)}`, { color: theme.error }),
        width,
      ),
    );
  lines.push(
    fitLine(
      paint(
        `  ${fit('Name', nameWidth)} ${fit('Entity', 16)} ${fit('Time', 7)}${barWidth ? ` ${fit('', barWidth)}` : ''}${wide ? ` ${fit('Started (UTC)', 19)} ${fit('Environment', 12)}` : ''}`,
        { color: theme.muted },
      ),
      width,
    ),
  );
  traces.slice(start, start + rows).forEach((trace, index) => {
    const isCursor = start + index === cursor;
    const status = mark(trace.status, theme);
    const background = isCursor ? theme.selectedBackground : undefined;
    const entity = trace.entityName ?? trace.entityId ?? undefined;
    const line =
      paint(`${status.text} `, { color: status.color, background }) +
      paint(fit(safeText(trace.name || trace.traceId), nameWidth), {
        color: isCursor ? theme.accent : theme.text,
        bold: isCursor,
        background,
      }) +
      paint(' ', { background }) +
      paint(fit(safeText(entity ?? '—'), 16), {
        color: entity ? colorFor(entity, theme.palette) : theme.muted,
        background,
      }) +
      paint(` ${fit(formatDuration(trace.durationMs), 7)}`, { color: theme.secondary, background }) +
      (barWidth
        ? paint(' ', { background }) + durationBar(trace.durationMs, slowest, trace.status, barWidth, theme, background)
        : '') +
      paint(wide ? ` ${fit(formatTime(trace.startedAt), 19)} ${fit(safeText(trace.environment ?? '—'), 12)}` : '', {
        color: theme.secondary,
        background,
      });
    lines.push(fitLine(line, width));
  });
  if (state?.kind === 'loading') lines.push(paint(`◌ ${state.message}`, { color: theme.muted }));
  return lines;
}
/** One line naming what went wrong, shown near the top so it is visible without scrolling. */
function errorSummary(error: unknown): string {
  const message =
    typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : payloadText(error);
  return message.replace(/\s+/g, ' ').trim();
}

const labelWidth = 13;
const label = (name: string) => name.padEnd(labelWidth);

function overview(row: TreeRow, detail: PlatformSpanDetail | undefined, bounds?: TraceBounds): string[] {
  const span = row.span;
  const total = bounds ? bounds.end - bounds.start : 0;
  const placement = bounds ? spanPlacement(span, bounds) : undefined;
  const share = placement ? Math.max(0, placement.end - placement.start) : 0;
  const lines = [
    `${label('Name')}${span.name || span.spanId}`,
    `${label('Type')}${span.spanType || '—'}${span.isEvent ? ' (event)' : ''}`,
    `${label('Status')}${span.status}`,
    ...(span.error != null ? [`${label('Error')}${errorSummary(span.error)}`] : []),
    `${label('Started')}${formatTime(span.startedAt)}`,
    `${label('Ended')}${span.endedAt ? formatTime(span.endedAt) : span.status === 'running' ? 'still running' : '—'}`,
    `${label('Duration')}${span.durationMs === null ? (span.status === 'running' ? 'in progress' : 'unknown') : formatDuration(span.durationMs)}`,
    ...(placement && total > 0
      ? [
          `${label('Timeline')}${hbar(share, 10).padEnd(10)} ${Math.round(share * 100)}% · from +${formatDuration(Math.max(0, placement.offset))}`,
        ]
      : []),
    `${label('Entity')}${[span.entityType, span.entityName ?? span.entityId].filter(Boolean).join(' ') || '—'}`,
    `${label('Span')}${span.spanId}`,
    `${label('Parent')}${span.parentSpanId ? (row.orphan ? `${span.parentSpanId} (not in this trace)` : span.parentSpanId) : 'none (root)'}`,
  ];
  if (detail) {
    lines.push(
      `${label('Run')}${detail.runId ?? '—'}`,
      `${label('Thread')}${detail.threadId ?? '—'}`,
      `${label('Resource')}${detail.resourceId ?? '—'}`,
      `${label('Environment')}${detail.environment ?? 'none (project-wide)'}`,
    );
  }
  if (span.error != null) lines.push('', 'Error details', ...payloadText(span.error).split('\n'));
  return lines.map(line => redactText(safeText(line)));
}

/** Wraps a `Label        value` line so continuation lines stay under the value. */
function field(line: string, width: number): string[] {
  if (!/^\S.{11}\s/.test(line) || width <= labelWidth + 8) return wrapLines(line, width);
  const [first = '', ...rest] = wrapLines(line.slice(labelWidth), width - labelWidth);
  return [line.slice(0, labelWidth) + first, ...rest.map(part => ' '.repeat(labelWidth) + part)];
}

interface TraceGeometry {
  /** Width of the span tree; the whole width in waterfall mode. */
  treeWidth: number;
  /** Columns of each tree row given to its timeline bar; 0 for none. */
  gutter: number;
  /** Waterfall mode: no detail pane, and a time axis over the spans. */
  axis: boolean;
}

/** How the trace view splits the width: wide terminals get a timeline bar beside every span. */
function traceGeometry(width: number, waterfall: boolean): TraceGeometry {
  if (waterfall) {
    const names = Math.max(20, Math.min(48, Math.floor(width * 0.38)));
    return { treeWidth: width, gutter: Math.max(10, width - names - 2), axis: true };
  }
  if (width >= 110) {
    const treeWidth = Math.max(56, Math.min(80, Math.floor(width * 0.5)));
    return { treeWidth, gutter: Math.min(26, treeWidth - 2 - 32), axis: false };
  }
  return { treeWidth: Math.max(24, Math.min(48, Math.floor(width * 0.4))), gutter: 0, axis: false };
}

/** A span's bar on the trace timeline, with faint quarter guides behind it. */
function timelineCell(span: PlatformSpanSummary, bounds: TraceBounds | undefined, width: number, theme: Theme): string {
  if (!bounds || width <= 0) return ' '.repeat(Math.max(0, width));
  const placement = spanPlacement(span, bounds);
  const cells = waterfallCells(placement.start, placement.end, width);
  const guides = new Set([0.25, 0.5, 0.75].map(at => Math.round(at * width)));
  let out = '';
  let run = '';
  const flush = () => {
    if (run) out += paint(run, { color: spanColor(span, theme) });
    run = '';
  };
  [...cells].forEach((char, index) => {
    if (char !== ' ') return void (run += char);
    flush();
    out += guides.has(index) ? paint('┊', { color: theme.borderMuted }) : ' ';
  });
  flush();
  return out;
}

function traceView({
  rows,
  bounds,
  geometry,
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
  bounds: TraceBounds | undefined;
  geometry: TraceGeometry;
  cursor: number;
  detail: PlatformSpanDetail | undefined;
  detailState: ViewState | undefined;
  traceState: ViewState | undefined;
  tab: number;
  scroll: number;
  height: number;
  width: number;
  theme: Theme;
}): string[] {
  const { treeWidth, gutter, axis } = geometry;
  const detailWidth = Math.max(10, width - treeWidth - 3);
  const paneHeight = traceState ? height - 1 : height;
  const visibleRows = Math.max(1, paneHeight - (axis ? 1 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(visibleRows / 2), rows.length - visibleRows));
  const row = rows[cursor];
  let lines: string[] = [];
  let note: string | undefined;
  if (row && !axis) {
    if (tab === 0) {
      lines = overview(row, detail, bounds).flatMap(line => field(line, detailWidth - 1));
      const split = timeSplit(
        row.span,
        rows.filter(other => other.span.parentSpanId === row.span.spanId).map(other => other.span),
        detailWidth - 1,
        theme,
      );
      // The split goes under the timing fields, before who ran it.
      if (split.length) {
        const at = lines.findIndex(line => line.startsWith('Entity'));
        lines.splice(at < 0 ? lines.length : at, 0, '', ...split, '');
      }
    } else if (detail) {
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

  const treeInner = axis ? treeWidth : treeWidth - 2;
  const nameWidth = gutter ? treeInner - gutter - 1 : treeInner;
  const border = paint('│', { color: theme.borderMuted });
  const treeLines = rows.slice(start, start + visibleRows).map((item, index) => {
    const isCursor = start + index === cursor;
    const status = mark(item.span.status, theme);
    const background = isCursor ? theme.selectedBackground : undefined;
    const name =
      paint('  '.repeat(Math.min(item.depth, 8)), { color: theme.muted, background }) +
      (item.orphan ? paint('? ', { color: theme.warning, background }) : '') +
      paint(`${status.text} `, { color: status.color, background }) +
      paint(safeText(item.span.name || item.span.spanId), {
        color: isCursor ? theme.accent : theme.text,
        bold: isCursor,
        background,
      }) +
      paint(` ${formatDuration(item.span.durationMs)}`, { color: theme.muted, background });
    const text = gutter
      ? `${fitLine(name, nameWidth, true)} ${timelineCell(item.span, bounds, gutter, theme)}`
      : fitLine(name, treeInner);
    return isCursor ? withBackground(text, theme.selectedBackground, treeInner) : text;
  });
  const axisLine = axis
    ? [
        fitLine(kindLegend(theme), nameWidth, true) +
          ' ' +
          paint(timeAxis(bounds ? bounds.end - bounds.start : 0, 0, gutter, gutter), { color: theme.muted }),
      ]
    : [];
  if (axis) {
    const out = traceState
      ? [
          fitLine(
            paint(`${traceState.kind === 'loading' ? '◌ ' : 'Refresh failed: '}${safeText(traceState.message)}`, {
              color: traceState.kind === 'loading' ? theme.muted : theme.error,
            }),
            width,
          ),
        ]
      : [];
    return [...out, ...axisLine, ...block(treeLines, visibleRows)];
  }
  const treePane = block(treeLines, paneHeight).map(line => `${fitLine(line, treeInner, true)} ${border}`);

  const detailInner = detailWidth - 1;
  const tabRow = tabs
    .map((label, index) =>
      paint(`${index === tab ? `[${label}]` : ` ${label} `} `, {
        color: index === tab ? theme.accent : theme.muted,
        bold: index === tab,
      }),
    )
    .join('');
  const detailLines = [fitLine(tabRow, detailInner)];
  if (note) detailLines.push(fitLine(paint(note, { color: theme.warning }), detailInner));
  if (tab !== 0 && !detail && detailState) detailLines.push(...stateView(theme, detailInner, detailState));
  else
    detailLines.push(
      ...lines
        .slice(offset, offset + payloadRows)
        .map(line => fitLine(paint(line, { color: theme.secondary }), detailInner)),
    );
  if (tab === 0 && detailState && detailState.kind !== 'loading')
    detailLines.push(
      fitLine(paint(`Span details unavailable: ${safeText(detailState.message)}`, { color: theme.error }), detailInner),
    );
  const detailPane = block(detailLines, paneHeight).map(line => ` ${line}`);

  const out: string[] = [];
  if (traceState)
    out.push(
      fitLine(
        paint(`${traceState.kind === 'loading' ? '◌ ' : 'Refresh failed: '}${safeText(traceState.message)}`, {
          color: traceState.kind === 'loading' ? theme.muted : theme.error,
        }),
        width,
      ),
    );
  out.push(
    ...columns(
      [
        { lines: treePane, width: treeWidth },
        { lines: detailPane, width: detailWidth },
      ],
      paneHeight,
    ),
  );
  return out;
}

function logList(
  logs: PlatformLogRecord[],
  state: ViewState | undefined,
  cursor: number,
  height: number,
  width: number,
  theme: Theme,
): string[] {
  if (!logs.length) return state ? stateView(theme, width, state) : [];
  const selected = logs[cursor];
  const message = selected ? wrapLines(redactText(safeText(selected.message)), width - 2).slice(0, 4) : [];
  const rows = Math.max(1, height - message.length - 2 - (state ? 1 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), logs.length - rows));
  const lines: string[] = [];
  if (state)
    lines.push(
      fitLine(
        paint(state.kind === 'loading' ? `◌ ${state.message}` : `Refresh failed: ${safeText(state.message)}`, {
          color: state.kind === 'loading' ? theme.muted : theme.error,
        }),
        width,
      ),
    );
  logs.slice(start, start + rows).forEach((log, index) => {
    const isCursor = start + index === cursor;
    const background = isCursor ? theme.selectedBackground : undefined;
    lines.push(
      fitLine(
        paint('▎', { color: levelColor(log.level, theme), background }) +
          paint(`${formatTime(log.timestamp)} `, { color: theme.muted, background }) +
          paint(fit(log.level.toUpperCase(), 5), {
            color: levelColor(log.level, theme),
            bold: log.level === 'error' || log.level === 'fatal',
            inverse: log.level === 'error' || log.level === 'fatal',
            background,
          }) +
          paint(' ', { background }) +
          paint(redactText(safeText(log.message.replace(/\s+/g, ' '))), {
            color: isCursor ? theme.accent : theme.text,
            background,
          }),
        width,
      ),
    );
  });
  if (selected) {
    lines.push(
      '',
      fitLine(
        paint('▎', { color: levelColor(selected.level, theme) }) +
          paint(
            safeText(
              [
                selected.entityName,
                selected.environment ?? 'no environment',
                selected.traceId && `trace ${selected.traceId}`,
              ]
                .filter(Boolean)
                .join(' · '),
            ),
            { color: theme.muted },
          ),
        width,
      ),
      ...message.map(line => fitLine(paint(line, { color: theme.secondary }), width)),
    );
  }
  return lines;
}

/** A score as the scorer reported it; scales are the scorer's own, so it is never turned into a percentage. */
const scoreText = (score: number | null) =>
  score === null ? '—' : Number.isInteger(score) ? String(score) : score.toFixed(3).replace(/0+$/, '');

function scoreList(
  scores: PlatformScoreRecord[],
  state: ViewState | undefined,
  cursor: number,
  height: number,
  width: number,
  theme: Theme,
): string[] {
  if (!scores.length) return state ? stateView(theme, width, state) : [];
  const selected = scores[cursor];
  const reason = selected?.reason ? wrapLines(redactText(safeText(selected.reason)), width - 2).slice(0, 4) : [];
  const rows = Math.max(1, height - reason.length - 3 - (state ? 1 : 0));
  const start = Math.max(0, Math.min(cursor - Math.floor(rows / 2), scores.length - rows));
  const unit = unitScale(scores);
  const meterWidth = width >= 90 ? 10 : 0;
  const scorerWidth = Math.max(10, Math.min(28, width - 19 - 8 - 20 - (meterWidth ? meterWidth + 1 : 0)));
  const lines: string[] = [];
  if (state)
    lines.push(
      fitLine(
        paint(state.kind === 'loading' ? `◌ ${state.message}` : `Refresh failed: ${safeText(state.message)}`, {
          color: state.kind === 'loading' ? theme.muted : theme.error,
        }),
        width,
      ),
    );
  lines.push(
    fitLine(
      paint(
        `${fit('Time (UTC)', 19)} ${fit('Score', 7)} ${meterWidth ? `${fit('', meterWidth)} ` : ''}${fit('Scorer', scorerWidth)} Entity`,
        { color: theme.muted },
      ),
      width,
    ),
  );
  scores.slice(start, start + rows).forEach((score, index) => {
    const isCursor = start + index === cursor;
    const background = isCursor ? theme.selectedBackground : undefined;
    lines.push(
      fitLine(
        paint(`${fit(formatTime(score.timestamp), 19)} `, { color: theme.muted, background }) +
          paint(`${fit(scoreText(score.score), 7)} `, { color: theme.text, bold: true, background }) +
          (meterWidth
            ? (unit.has(score.scorerId) && score.score !== null
                ? meter(score.score, meterWidth, colorFor(score.scorerId, theme.palette), theme.borderMuted)
                : ' '.repeat(meterWidth)) + paint(' ', { background })
            : '') +
          paint('● ', { color: colorFor(score.scorerId, theme.palette), background }) +
          paint(`${fit(safeText(score.scorerName ?? score.scorerId), scorerWidth - 2)} `, {
            color: isCursor ? theme.accent : theme.text,
            background,
          }) +
          paint(safeText(score.entityName ?? '—'), { color: theme.secondary, background }),
        width,
      ),
    );
  });
  if (selected) {
    lines.push(
      '',
      fitLine(
        paint(
          safeText(
            [
              `scorer ${selected.scorerId}`,
              selected.entityType && selected.entityName && `${selected.entityType} ${selected.entityName}`,
              selected.environment ?? 'no environment',
              selected.traceId && `trace ${selected.traceId}`,
            ]
              .filter(Boolean)
              .join(' · '),
          ),
          { color: theme.muted },
        ),
        width,
      ),
      ...reason.map(line => fitLine(paint(line, { color: theme.secondary }), width)),
    );
  }
  return lines;
}
