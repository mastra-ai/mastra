import { stackedBar } from '../components/charts.js';
import { fitLine, paint } from '../components/style.js';
import { formatAgo } from '../format.js';
import type { Theme } from '../theme.js';

/** What the health strip and lifecycle need from a listed resource. */
export interface HealthItem {
  status: string;
  /** When it was created or started, for the history strip. */
  at?: string | null;
}

const good = new Set(['ready', 'running', 'success']);
const bad = new Set(['failed', 'crashed', 'error']);
const moving = new Set([
  'provisioning',
  'queued',
  'uploading',
  'starting',
  'building',
  'deploying',
  'recording',
  'paused',
]);

export function healthColor(status: string, theme: Theme): string {
  if (good.has(status)) return theme.success;
  if (bad.has(status)) return theme.error;
  if (moving.has(status)) return theme.warning;
  return theme.muted;
}

export function healthGlyph(status: string): string {
  if (good.has(status)) return '●';
  if (bad.has(status)) return '✕';
  if (moving.has(status)) return '◌';
  return '○';
}

/** Healthy first, then in progress, then failed, then the rest, so the bar always reads the same way. */
const rank = (status: string) => (good.has(status) ? 0 : moving.has(status) ? 1 : bad.has(status) ? 2 : 3);

/**
 * Two lines over a listing: one bar split by status with its counts, then each item as a cell
 * oldest to newest with how the streak stands. Nothing for fewer than two items.
 */
export function healthStrip(items: HealthItem[], width: number, theme: Theme): string[] {
  if (items.length < 2 || width < 50) return [];
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const statuses = [...counts].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1]);
  const barWidth = Math.min(24, Math.max(8, Math.floor(width * 0.2)));
  const bar = stackedBar(
    statuses.map(([status, count]) => ({ value: count, color: healthColor(status, theme) })),
    barWidth,
  );
  const legend = statuses
    .map(([status, count]) => paint(`${healthGlyph(status)} ${count} ${status}`, { color: healthColor(status, theme) }))
    .join('  ');
  const lines = [fitLine(`${paint('health  ', { color: theme.muted })}${bar}  ${legend}`, width)];

  const dated = items.filter(item => item.at).sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!));
  if (dated.length >= 2) {
    const cells = timeline(dated, barWidth, theme);
    const newest = dated.at(-1)!;
    let streak = 0;
    for (let index = dated.length - 1; index >= 0 && good.has(dated[index]!.status); index--) streak++;
    const lastFailure = dated.filter(item => bad.has(item.status)).at(-1);
    const note = bad.has(newest.status)
      ? paint(`✕ the newest failed ${formatAgo(newest.at!)}`, { color: theme.error, bold: true })
      : streak >= 3
        ? paint(`✦ ${streak} healthy in a row`, { color: theme.success })
        : lastFailure
          ? paint(`last failure ${formatAgo(lastFailure.at!)}`, { color: theme.warning })
          : paint(`newest ${formatAgo(newest.at!)}`, { color: theme.muted });
    lines.push(
      fitLine(
        `${paint('history ', { color: theme.muted })}${cells}  ${paint(`${stamp(dated[0]!.at!, newest.at!)} → ${stamp(newest.at!, dated[0]!.at!)}`, { color: theme.muted })}  ${note}`,
        width,
      ),
    );
  }
  return lines;
}

/**
 * Items placed along a track by when they happened, so a burst of deploys bunches up and a quiet
 * week shows as a long run of track. A failure wins a cell it shares with anything else.
 */
function timeline(dated: HealthItem[], width: number, theme: Theme): string {
  const first = Date.parse(dated[0]!.at!);
  const span = Math.max(1, Date.parse(dated.at(-1)!.at!) - first);
  const cells: (HealthItem | undefined)[] = Array.from({ length: width });
  for (const item of dated) {
    const at = Math.round(((Date.parse(item.at!) - first) / span) * (width - 1));
    if (!cells[at] || !bad.has(cells[at]!.status)) cells[at] = item;
  }
  return cells
    .map(item =>
      item
        ? paint(healthGlyph(item.status), { color: healthColor(item.status, theme) })
        : paint('─', { color: theme.borderMuted }),
    )
    .join('');
}

/** A short label for a timeline end: the time when both ends fall on one day, else the date. */
function stamp(iso: string, other: string): string {
  const text = new Date(iso).toISOString();
  return text.slice(0, 10) === new Date(other).toISOString().slice(0, 10) ? text.slice(11, 16) : text.slice(5, 10);
}

const deployStages = ['queued', 'uploading', 'building', 'deploying', 'running'];

/**
 * A deploy's progress as a row of stages: done ones filled, the current one ringed, a failure
 * marked where the deploy last was. Statuses off the path (sleeping, stopped) show only themselves.
 */
export function deployLifecycle(status: string, width: number, theme: Theme): string {
  const index = deployStages.indexOf(status === 'starting' ? 'uploading' : status);
  const failed = bad.has(status) || status === 'cancelled';
  if (index < 0 && !failed) {
    return fitLine(paint(`${healthGlyph(status)} ${status}`, { color: healthColor(status, theme) }), width);
  }
  const reached = failed ? deployStages.length - 1 : index;
  const steps = deployStages.map((stage, at) => {
    if (failed && at === reached) return { glyph: '✕', label: status, color: theme.error, bold: true };
    if (at < reached || (at === reached && stage === 'running'))
      return { glyph: '●', label: stage, color: theme.success, bold: false };
    if (at === reached) return { glyph: '◉', label: stage, color: theme.warning, bold: true };
    return { glyph: '○', label: stage, color: theme.muted, bold: false };
  });
  // A failure replaces the last stage; it can't say which stage failed, so it doesn't pretend to.
  const full = steps.map(step => `${step.glyph} ${step.label}`).join(' ─ ');
  if (full.length <= width) {
    return steps
      .map(step => paint(`${step.glyph} ${step.label}`, { color: step.color, bold: step.bold }))
      .join(paint(' ─ ', { color: theme.borderMuted }));
  }
  // Narrow: the stages as a track of dots, then the stage it's at.
  const current = steps[reached]!;
  return fitLine(
    steps
      .map(step => paint(step.glyph, { color: step.color, bold: step.bold }))
      .join(paint('─', { color: theme.borderMuted })) +
      paint(`  ${current.label}`, { color: current.color, bold: true }) +
      (failed ? '' : paint(` · stage ${reached + 1} of ${steps.length}`, { color: theme.muted })),
    width,
  );
}
