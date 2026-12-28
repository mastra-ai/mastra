import { visibleWidth } from '@earendil-works/pi-tui';
import type {
  PlatformLogLevel,
  PlatformLogRecord,
  PlatformScoreRecord,
  PlatformSpanSummary,
  PlatformTraceStatus,
  PlatformTraceSummary,
} from '@mastra/platform';
import {
  buckets,
  colorFor,
  columnChart,
  hbar,
  meter,
  percentile,
  pill,
  ruler,
  sparkline,
  stackedBar,
} from '../components/charts.js';
import { fitLine, paint } from '../components/style.js';
import { safeText } from '../conversation.js';
import { fit, formatDuration } from '../format.js';
import type { Theme } from '../theme.js';

const statuses: PlatformTraceStatus[] = ['success', 'running', 'error'];

export const statusColor = (status: PlatformTraceStatus, theme: Theme) =>
  status === 'error' ? theme.error : status === 'running' ? theme.warning : theme.success;

/** Hours and minutes, UTC, for chart axes. */
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 16);

/** A section heading drawn into a rule: `── pulse · 25 traces ─────`. */
export function section(title: string, width: number, theme: Theme, note = ''): string {
  const head = ` ${title} `;
  const tail = note ? ` ${note} ` : '';
  const fill = Math.max(0, width - visibleWidth(head) - visibleWidth(tail) - 3);
  return fitLine(
    paint('──', { color: theme.borderMuted }) +
      paint(head, { color: theme.accent, bold: true }) +
      paint('─'.repeat(fill), { color: theme.borderMuted }) +
      (tail ? paint(tail, { color: theme.muted }) : '') +
      paint('─', { color: theme.borderMuted }),
    width,
  );
}

/** Chart on the left, facts on the right, the chart's time axis under it. */
function panel(chart: string[], axis: string, side: string[], width: number): string[] {
  const rows = chart.map((line, index) => fitLine(`${line}   ${side[index] ?? ''}`, width));
  return [...rows, fitLine(`${axis}   ${side[chart.length] ?? ''}`, width)];
}

export function axisFor(range: { start: number; end: number }, width: number, theme: Theme): string {
  const end = clock(range.end);
  return paint(
    ruler(
      [
        { at: 0, text: clock(range.start) },
        { at: width - end.length, text: end },
      ],
      width,
    ),
    { color: theme.muted },
  );
}

const counted = (count: number, singular: string, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

/** Who appears most on the page, as colored legend entries. */
export function legend(names: Map<string, number>, theme: Theme, room: number): string {
  let used = 0;
  const parts: string[] = [];
  for (const [name, count] of names) {
    const text = ` ${safeText(name)} ${count}`;
    if (used + text.length + 2 > room) break;
    used += text.length + 2;
    parts.push(paint('●', { color: colorFor(name, theme.palette) }) + paint(text, { color: theme.secondary }));
  }
  return parts.join('  ');
}

export function tally<T>(items: T[], key: (item: T) => string | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const name = key(item);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Map([...counts].sort((a, b) => b[1] - a[1]));
}

/**
 * The traces page at a glance: when they ran (stacked by outcome), how long they took, who ran
 * them, and whether anything failed. Drawn from the loaded page only, and says so.
 */
export function tracePulse(traces: PlatformTraceSummary[], width: number, theme: Theme): string[] {
  const chartWidth = Math.max(12, Math.min(56, Math.floor(width * 0.4)));
  const sideWidth = width - chartWidth - 3;
  if (traces.length < 2 || sideWidth < 30) return [];
  const range = buckets(traces, trace => (trace.startedAt ? Date.parse(trace.startedAt) : undefined), chartWidth);
  if (!range) return [];
  const chart = columnChart(
    range.slices.map(slice =>
      statuses.map(status => ({
        value: slice.filter(trace => trace.status === status).length,
        color: statusColor(status, theme),
      })),
    ),
    3,
    theme.borderMuted,
  );
  const count = (status: PlatformTraceStatus) => traces.filter(trace => trace.status === status).length;
  const [ok, running, failed] = [count('success'), count('running'), count('error')];
  const durations = traces.map(trace => trace.durationMs).filter((ms): ms is number => typeof ms === 'number');
  const chronological = [...traces]
    .filter(trace => trace.startedAt)
    .sort((a, b) => a.startedAt!.localeCompare(b.startedAt!))
    .map(trace => trace.durationMs);
  const entities = tally(traces, trace => trace.entityName ?? trace.entityId ?? undefined);
  const barWidth = Math.min(18, Math.max(8, sideWidth - 40));
  const label = (text: string) => paint(text.padEnd(9), { color: theme.muted });
  const latency =
    durations.length > 0
      ? paint(
          `p50 ${formatDuration(percentile(durations, 50)!)} · p95 ${formatDuration(percentile(durations, 95)!)} · max ${formatDuration(Math.max(...durations))}`,
          {
            color: theme.secondary,
          },
        )
      : paint('no finished traces', { color: theme.muted });
  const side = [
    label('outcome') +
      stackedBar(
        [
          { value: ok, color: theme.success },
          { value: running, color: theme.warning },
          { value: failed, color: theme.error },
        ],
        barWidth,
      ) +
      '  ' +
      paint(`● ${ok} ok`, { color: theme.success }) +
      paint(`  ✕ ${failed} failed`, { color: failed ? theme.error : theme.muted }) +
      (running ? paint(`  ◌ ${running} running`, { color: theme.warning }) : ''),
    label('latency') +
      paint(sparkline(chronological.slice(-barWidth)).padEnd(barWidth), { color: theme.highlight }) +
      '  ' +
      latency,
    label('agents') +
      stackedBar(
        [...entities].map(([name, value]) => ({ value, color: colorFor(name, theme.palette) })),
        barWidth,
      ) +
      '  ' +
      legend(entities, theme, sideWidth - 11 - barWidth),
    failed
      ? paint(`✕ ${counted(failed, 'trace')} failed · / status:error lists only those`, { color: theme.error })
      : running
        ? paint(`◌ ${counted(running, 'trace')} still running`, { color: theme.warning })
        : paint('✦ all green on this page', { color: theme.success }),
  ];
  return [
    section('pulse', width, theme, `${counted(traces.length, 'trace')} on this page`),
    ...panel(chart, axisFor(range, chartWidth, theme), side, width),
  ];
}

/** A small bar for a trace's duration against the slowest on the page. */
export function durationBar(
  duration: number | null,
  max: number,
  status: PlatformTraceStatus,
  width: number,
  theme: Theme,
  background?: string,
): string {
  const bar = duration === null || max <= 0 ? '' : hbar(duration / max, width);
  const color =
    status === 'error' ? theme.error : duration !== null && duration >= max * 0.8 ? theme.warning : theme.highlight;
  return paint(bar.padEnd(width), { color, background });
}

export interface TraceBounds {
  start: number;
  end: number;
}

function spanEnd(span: PlatformSpanSummary, now: number): number {
  if (span.endedAt) return Date.parse(span.endedAt);
  if (span.startedAt && span.durationMs !== null) return Date.parse(span.startedAt) + span.durationMs;
  if (span.status === 'running') return now;
  return Number.NaN;
}

/** When the trace started and ended, across all its spans; running spans run until now. */
export function traceBounds(spans: PlatformSpanSummary[], now = Date.now()): TraceBounds | undefined {
  const starts = spans.map(span => (span.startedAt ? Date.parse(span.startedAt) : Number.NaN)).filter(Number.isFinite);
  if (!starts.length) return undefined;
  const ends = spans.map(span => spanEnd(span, now)).filter(Number.isFinite);
  const start = Math.min(...starts);
  return { start, end: Math.max(start, ...ends) };
}

/** Where a span sits on its trace's timeline, as fractions of the whole. */
export function spanPlacement(span: PlatformSpanSummary, bounds: TraceBounds, now = Date.now()) {
  const total = bounds.end - bounds.start || 1;
  const start = span.startedAt ? Date.parse(span.startedAt) : bounds.start;
  const end = spanEnd(span, now);
  return {
    start: (start - bounds.start) / total,
    end: ((Number.isFinite(end) ? end : start) - bounds.start) / total,
    offset: start - bounds.start,
  };
}

type SpanKind = 'agent' | 'model' | 'tool' | 'workflow' | 'other';

export function spanKind(span: PlatformSpanSummary): SpanKind {
  const type = (span.spanType ?? '').toLowerCase();
  const name = (span.name ?? '').toLowerCase();
  if (/model|llm|generation|inference/.test(type) || /^(llm|inference)\b/.test(name)) return 'model';
  if (/tool|mcp/.test(type) || /^tool\b/.test(name)) return 'tool';
  if (/agent/.test(type)) return 'agent';
  if (/workflow/.test(type)) return 'workflow';
  return 'other';
}

export function kindColor(kind: SpanKind, theme: Theme): string {
  if (kind === 'model') return theme.highlight;
  if (kind === 'tool') return theme.palette[2] ?? theme.accent;
  if (kind === 'agent') return theme.accent;
  if (kind === 'workflow') return theme.palette[4] ?? theme.warning;
  return theme.muted;
}

/** A span's bar color: failures and running spans first, otherwise what kind of work it was. */
export function spanColor(span: PlatformSpanSummary, theme: Theme): string {
  if (span.status === 'error') return theme.error;
  if (span.status === 'running') return theme.warning;
  return kindColor(spanKind(span), theme);
}

/** The colors of the waterfall, named. */
export function kindLegend(theme: Theme): string {
  return (['agent', 'model', 'tool', 'workflow', 'other'] as const)
    .map(kind => paint('█', { color: kindColor(kind, theme) }) + paint(` ${kind}`, { color: theme.muted }))
    .join('  ');
}

/** A model call: one generation, not the steps and inferences inside it. */
const isModelCall = (span: PlatformSpanSummary) =>
  span.spanType ? span.spanType === 'model_generation' : /^llm\b/i.test(span.name ?? '');
const isToolCall = (span: PlatformSpanSummary) =>
  span.spanType ? /tool_call$/.test(span.spanType) : /^tool\b/i.test(span.name ?? '');

/**
 * Where the time went: the slowest inference, else the slowest model or tool call, else the
 * slowest leaf that isn't a processor wrapping the whole stream.
 */
function hottest(spans: PlatformSpanSummary[]): PlatformSpanSummary | undefined {
  const slowest = (candidates: PlatformSpanSummary[]) =>
    candidates.filter(span => span.durationMs !== null).sort((a, b) => b.durationMs! - a.durationMs!)[0];
  const parents = new Set(spans.map(span => span.parentSpanId).filter(Boolean));
  return (
    slowest(spans.filter(span => span.spanType === 'model_inference')) ??
    slowest(spans.filter(span => isModelCall(span) || isToolCall(span))) ??
    slowest(spans.filter(span => !parents.has(span.spanId) && span.spanType !== 'processor_run'))
  );
}

/** One line on what the trace did: how long, how much model and tool work, and where time went. */
export function traceRibbon(
  spans: PlatformSpanSummary[],
  bounds: TraceBounds | undefined,
  width: number,
  theme: Theme,
): string {
  const failed = spans.filter(span => span.status === 'error').length;
  const running = spans.filter(span => span.status === 'running').length;
  const hot = hottest(spans);
  const dot = paint(' · ', { color: theme.muted });
  const parts = [
    paint(`◷ ${bounds ? formatDuration(bounds.end - bounds.start) : '…'}`, { color: theme.text, bold: true }),
    paint(`✦ ${counted(spans.filter(isModelCall).length, 'model call')}`, { color: theme.highlight }),
    paint(counted(spans.filter(isToolCall).length, 'tool call'), { color: theme.palette[2] }),
    failed
      ? paint(`✕ ${counted(failed, 'failed span')}`, { color: theme.error, bold: true })
      : running
        ? paint(`◌ ${counted(running, 'span')} running`, { color: theme.warning })
        : paint('✓ clean run', { color: theme.success }),
    hot
      ? paint('slowest ', { color: theme.muted }) +
        paint(`${safeText(hotName(hot, spans))} ${formatDuration(hot.durationMs)}`, { color: theme.warning })
      : '',
  ].filter(Boolean);
  return fitLine(parts.join(dot), width);
}

/**
 * A slowest span's name. An inference is named after the model call it ran in, since its own
 * name is only a step number.
 */
function hotName(hot: PlatformSpanSummary, spans: PlatformSpanSummary[]): string {
  if (hot.spanType !== 'model_inference') return hot.name || hot.spanId;
  const byId = new Map(spans.map(span => [span.spanId, span]));
  for (let parent = byId.get(hot.parentSpanId ?? ''); parent; parent = byId.get(parent.parentSpanId ?? '')) {
    if (isModelCall(parent)) return `inference in ${(parent.name || parent.spanId).replace(/^llm:\s*/i, '')}`;
  }
  return hot.name || hot.spanId;
}

/** Time labels over the waterfall: 0 at its left edge, the trace's length at its right. */
export function timeAxis(total: number, offset: number, gutter: number, width: number): string {
  const marks = [0, 0.25, 0.5, 0.75, 1].map(at => {
    const text = at === 0 ? '0' : formatDuration(total * at);
    return { at: offset + at * gutter - (at === 1 ? text.length : at === 0 ? 0 : text.length / 2), text };
  });
  return ruler(marks, width);
}

export const levels: PlatformLogLevel[] = ['fatal', 'error', 'warn', 'info', 'debug'];

export const levelColor = (level: string, theme: Theme) =>
  level === 'error' || level === 'fatal'
    ? theme.error
    : level === 'warn'
      ? theme.warning
      : level === 'debug'
        ? theme.muted
        : (theme.palette[2] ?? theme.secondary);

/** Logs on the page by time, stacked by level, with a count per level. */
/** A log message with its names, IDs and numbers taken out, so repeats of one problem group together. */
export function logPattern(message: string): string {
  return message
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '…')
    .replace(/\b[0-9a-f]{16,}\b/gi, '…')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

export function logPanel(logs: PlatformLogRecord[], width: number, theme: Theme, filtered = false): string[] {
  const chartWidth = Math.max(12, Math.min(56, Math.floor(width * 0.4)));
  if (logs.length < 2 || width - chartWidth - 3 < 30) return [];
  const range = buckets(logs, log => (log.timestamp ? Date.parse(log.timestamp) : undefined), chartWidth);
  if (!range) return [];
  const order = [...levels].reverse();
  const chart = columnChart(
    range.slices.map(slice =>
      order.map(level => ({ value: slice.filter(log => log.level === level).length, color: levelColor(level, theme) })),
    ),
    2,
    theme.borderMuted,
  );
  const present = levels
    .map(level => ({ level, count: logs.filter(log => log.level === level).length }))
    .filter(item => item.count > 0);
  const errors = logs.filter(log => log.level === 'error' || log.level === 'fatal').length;
  const patterns = tally(logs, log => logPattern(safeText(log.message)));
  const [loudest, repeats = 0] = [...patterns][0] ?? [];
  const side = [
    present
      .map(
        item =>
          pill(item.level.toUpperCase(), levelColor(item.level, theme)) +
          paint(` ${item.count}`, { color: theme.secondary }),
      )
      .join('  '),
    errors
      ? paint(`✕ ${counted(errors, 'error')} on this page${filtered ? '' : ' · v shows one level'}`, {
          color: theme.error,
        })
      : paint('✦ no errors on this page', { color: theme.success }),
    loudest && repeats > 1
      ? paint('loudest ', { color: theme.muted }) +
        paint(`×${repeats} `, { color: theme.warning, bold: true }) +
        paint(loudest, { color: theme.secondary })
      : '',
  ];
  return [
    section('levels', width, theme, `${counted(logs.length, 'log')} on this page`),
    ...panel(chart, axisFor(range, chartWidth, theme), side, width),
  ];
}

/** Whether every loaded score of a scorer sits between 0 and 1, so a 0–1 meter is honest. */
export function unitScale(scores: PlatformScoreRecord[]): Set<string> {
  const byScorer = new Map<string, boolean>();
  for (const score of scores) {
    const within = score.score === null || (score.score >= 0 && score.score <= 1);
    byScorer.set(score.scorerId, (byScorer.get(score.scorerId) ?? true) && within);
  }
  return new Set([...byScorer].filter(([, within]) => within).map(([id]) => id));
}

const number = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));

/** Each scorer on the page: how many scores, their average and range, and how they moved over time. */
export function scorePanel(scores: PlatformScoreRecord[], width: number, theme: Theme, rows: number): string[] {
  const groups = new Map<string, PlatformScoreRecord[]>();
  for (const score of scores) groups.set(score.scorerId, [...(groups.get(score.scorerId) ?? []), score]);
  if (!groups.size || width < 60 || rows < 1) return [];
  const unit = unitScale(scores);
  const nameWidth = Math.min(24, Math.max(12, Math.floor(width * 0.22)));
  // Name, count, average, meter and range take what they need; the trend gets the rest.
  const trendWidth = Math.max(4, Math.min(24, width - nameWidth - 2 - 8 - 10 - 12 - 2 - 14));
  const lines = [...groups].slice(0, rows).map(([id, group]) => {
    const values = group.map(score => score.score).filter((value): value is number => value !== null);
    const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
    const chronological = [...group]
      .sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? ''))
      .map(score => score.score);
    const name = safeText(group[0]!.scorerName ?? id);
    return fitLine(
      paint('● ', { color: colorFor(id, theme.palette) }) +
        paint(fit(name, nameWidth), { color: theme.text }) +
        paint(` n ${String(group.length).padEnd(4)}`, { color: theme.muted }) +
        paint(`avg ${(average === undefined ? '—' : number(average)).padEnd(6)}`, { color: theme.text, bold: true }) +
        (unit.has(id) && average !== undefined
          ? meter(average, 12, colorFor(id, theme.palette), theme.borderMuted)
          : ' '.repeat(12)) +
        paint(`  ${sparkline(chronological.slice(-trendWidth), unit.has(id) ? 1 : undefined).padEnd(trendWidth)}`, {
          color: colorFor(id, theme.palette),
        }) +
        (values.length > 1
          ? paint(`  ${number(Math.min(...values))}–${number(Math.max(...values))}`, { color: theme.muted })
          : ''),
      width,
    );
  });
  return [section('scorers', width, theme, `${counted(scores.length, 'score')} on this page`), ...lines];
}

/** Which kind of work claims an instant that several children cover: the most specific. */
const claim: SpanKind[] = ['model', 'tool', 'workflow', 'agent', 'other'];

/**
 * Where a span's time went: each instant goes to the most specific kind of work among the
 * direct children running then (a model call over the processor wrapping it), and instants no
 * child covers are the span's own. The parts add up to the span's duration. Nothing for a span
 * without timed children.
 */
export function timeSplit(
  span: PlatformSpanSummary,
  children: PlatformSpanSummary[],
  width: number,
  theme: Theme,
): string[] {
  const total = span.durationMs ?? 0;
  const from = span.startedAt ? Date.parse(span.startedAt) : Number.NaN;
  if (total <= 0 || !Number.isFinite(from) || width < 30) return [];
  const until = from + total;
  const intervals = children
    .filter(child => child.startedAt && (child.durationMs ?? 0) > 0)
    .map(child => {
      const start = Math.max(from, Date.parse(child.startedAt!));
      return { start, end: Math.min(until, start + child.durationMs!), kind: spanKind(child) };
    })
    .filter(interval => interval.end > interval.start);
  if (!intervals.length) return [];
  const edges = [...new Set([from, until, ...intervals.flatMap(interval => [interval.start, interval.end])])].sort(
    (a, b) => a - b,
  );
  const spent = new Map<SpanKind | 'itself', number>();
  for (let index = 0; index < edges.length - 1; index++) {
    const [a, b] = [edges[index]!, edges[index + 1]!];
    const covering = intervals
      .filter(interval => interval.start <= a && interval.end >= b)
      .map(interval => interval.kind);
    const owner = claim.find(kind => covering.includes(kind)) ?? 'itself';
    spent.set(owner, (spent.get(owner) ?? 0) + (b - a));
  }
  const segments = [...spent]
    .filter(([, ms]) => ms > 0)
    .sort((a, b) => (a[0] === 'itself' ? 1 : b[0] === 'itself' ? -1 : b[1] - a[1]))
    .map(([name, ms]) => ({
      value: ms,
      color: name === 'itself' ? theme.borderMuted : kindColor(name, theme),
      name,
    }));
  const legendText = segments
    .map(segment => paint(`● ${segment.name} ${formatDuration(segment.value)}`, { color: segment.color }))
    .join('  ');
  return [
    paint('Where the time went', { color: theme.accent, bold: true }),
    stackedBar(segments, Math.min(24, width - 2)),
    ...wrapLegend(legendText, width),
  ];
}

/** Breaks a painted legend at its two-space gaps so it wraps between entries, not inside one. */
function wrapLegend(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const part of text.split('  ')) {
    if (line && visibleWidth(line) + 2 + visibleWidth(part) > width) {
      lines.push(line);
      line = part;
    } else line = line ? `${line}  ${part}` : part;
  }
  if (line) lines.push(line);
  return lines;
}
