import { buckets, colorFor, columnChart, ruler, stackedBar } from '../components/charts.js';
import { fitLine, paint } from '../components/style.js';
import { formatAgo, formatDuration } from '../format.js';
import type { Theme } from '../theme.js';
import { axisFor, legend, section, tally } from './observability-charts.js';

/** Something that happened at a time, in a group that colors it (an action, a user, a role). */
export interface Happening {
  at: number;
  group: string;
}

const plural = (count: number, noun: string) => `${count} ${count === 1 ? noun.replace(/s$/, '') : noun}`;

/** Chart rows with facts beside them, then the time axis under the chart. */
function beside(chart: string[], axis: string, side: string[], width: number): string[] {
  return [...chart, axis].map((line, index) => fitLine(`${line}   ${side[index] ?? ''}`, width));
}

/**
 * When things happened on the loaded page, stacked by group, with who or what was busiest
 * beside it. Says nothing for fewer than two timed happenings.
 */
export function activityPanel(
  title: string,
  noun: string,
  happenings: Happening[],
  width: number,
  theme: Theme,
  color: (group: string) => string = group => colorFor(group, theme.palette),
  /** What the groups are, as the legend's label: `who` for users, `what` for actions. */
  groupLabel = 'who',
): string[] {
  const chartWidth = Math.max(12, Math.min(48, Math.floor(width * 0.38)));
  const sideWidth = width - chartWidth - 3;
  if (happenings.length < 2 || sideWidth < 24) return [];
  const range = buckets(happenings, happening => happening.at, chartWidth);
  if (!range) return [];
  const groups = tally(happenings, happening => happening.group);
  const label = (text: string) => paint(text.padEnd(8), { color: theme.muted });
  const newest = Math.max(...happenings.map(happening => happening.at));
  // A burst has no shape over time worth a chart: say so, and show the mix instead.
  if (range.end - range.start < 60_000) {
    return [
      section(title, width, theme, `${plural(happenings.length, noun)} on this page`),
      fitLine(
        label(groupLabel) +
          stackedBar(
            [...groups].map(([group, value]) => ({ value, color: color(group) })),
            Math.min(24, chartWidth),
          ) +
          '  ' +
          legendIn(groups, color, theme, width - 34),
        width,
      ),
      fitLine(
        label('when') +
          paint(`all within a minute · newest ${formatAgo(new Date(newest).toISOString())}`, {
            color: theme.secondary,
          }),
        width,
      ),
    ];
  }
  const chart = columnChart(
    range.slices.map(slice =>
      [...groups.keys()].map(group => ({ value: slice.filter(h => h.group === group).length, color: color(group) })),
    ),
    3,
    theme.borderMuted,
  );
  const busiest = range.slices.reduce(
    (top, slice, index) => (slice.length > range.slices[top]!.length ? index : top),
    0,
  );
  const sliceMs = (range.end - range.start) / chartWidth;
  const side = [
    label(groupLabel) + legendIn(groups, color, theme, sideWidth - 8),
    label('busiest') +
      paint(
        range.end > range.start
          ? `${plural(range.slices[busiest]!.length, noun)} around ${new Date(range.start + sliceMs * (busiest + 0.5)).toISOString().slice(5, 16).replace('T', ' ')}`
          : `${plural(happenings.length, noun)} at once`,
        { color: theme.secondary },
      ),
    label('newest') + paint(formatAgo(new Date(newest).toISOString()), { color: theme.secondary }),
  ];
  return [
    section(title, width, theme, `${plural(happenings.length, noun)} on this page`),
    ...beside(chart, axisFor(range, chartWidth, theme), side, width),
  ];
}

/** Legend entries in their chart colors. */
function legendIn(groups: Map<string, number>, color: (group: string) => string, theme: Theme, room: number) {
  if ([...groups.keys()].every(group => color(group) === colorFor(group, theme.palette)))
    return legend(groups, theme, room);
  let used = 0;
  const parts: string[] = [];
  for (const [name, count] of groups) {
    const text = ` ${name} ${count}`;
    if (used + text.length + 2 > room) break;
    used += text.length + 2;
    parts.push(paint('●', { color: color(name) }) + paint(text, { color: theme.secondary }));
  }
  return parts.join('  ');
}

export interface Turn {
  role: string;
  /** Characters of shown text. */
  length: number;
  at: number;
  /** Tool calls in the message. */
  tools: number;
}

/** User turns in the accent color, the agent's in the highlight, tools in amber, the rest muted. */
export function roleColor(role: string, theme: Theme): string {
  if (role === 'user') return theme.accent;
  if (role === 'assistant') return theme.highlight;
  if (role === 'tool') return theme.warning;
  return theme.muted;
}

/**
 * The thread's shape: one column per message in order, as tall as it is long and colored by who
 * spoke, with the turn count, rough word count and how long the exchange ran beside it.
 */
export function conversationPanel(turns: Turn[], width: number, theme: Theme): string[] {
  const chartWidth = Math.max(12, Math.min(60, Math.floor(width * 0.42)));
  const sideWidth = width - chartWidth - 3;
  if (turns.length < 2 || sideWidth < 24) return [];
  const shown = turns.slice(-chartWidth);
  // Square roots keep one long answer from flattening every other turn.
  const chart = columnChart(
    shown.map(turn => [{ value: Math.sqrt(Math.max(1, turn.length)), color: roleColor(turn.role, theme) }]),
    3,
    theme.borderMuted,
  );
  const roles = tally(turns, turn => turn.role);
  const words = Math.round(turns.reduce((sum, turn) => sum + turn.length, 0) / 5.5);
  const tools = turns.reduce((sum, turn) => sum + turn.tools, 0);
  const times = turns.map(turn => turn.at).filter(Number.isFinite);
  const span = times.length ? Math.max(...times) - Math.min(...times) : 0;
  const label = (text: string) => paint(text.padEnd(8), { color: theme.muted });
  const side = [
    label('turns') + legendIn(roles, role => roleColor(role, theme), theme, sideWidth - 8),
    label('length') +
      paint(`~${words.toLocaleString('en-US')} words${tools ? ` · ${plural(tools, 'tool calls')}` : ''}`, {
        color: theme.secondary,
      }),
    label('ran') + paint(span > 0 ? formatDuration(span) : 'all at once', { color: theme.secondary }),
  ];
  const axis = paint(
    ruler(
      [
        { at: 0, text: 'first' },
        { at: shown.length - 4, text: 'last' },
      ],
      chartWidth,
    ),
    { color: theme.muted },
  );
  return [
    section('conversation', width, theme, `${plural(turns.length, 'messages')} on this page`),
    ...beside(
      chart.map(line => line + ' '.repeat(Math.max(0, chartWidth - shown.length))),
      axis,
      side,
      width,
    ),
  ];
}

export interface Run {
  status: string;
  at: number;
  created: number;
  updated: number;
  removed: number;
  durationMs?: number;
}

const runGood = new Set(['succeeded', 'completed', 'success']);
const runBad = new Set(['failed', 'error', 'cancelled']);

/**
 * An importer's runs, oldest to newest, as a strip of outcomes, with how often they succeed and
 * what they changed in total.
 */
export function runsPanel(runs: Run[], width: number, theme: Theme): string[] {
  if (runs.length < 2) return [];
  const ordered = [...runs].sort((a, b) => a.at - b.at);
  const strip = ordered
    .slice(-Math.max(8, Math.floor(width * 0.35)))
    .map(run =>
      runGood.has(run.status)
        ? paint('●', { color: theme.success })
        : runBad.has(run.status)
          ? paint('✕', { color: theme.error, bold: true })
          : paint('◌', { color: theme.warning }),
    )
    .join(' ');
  const finished = ordered.filter(run => runGood.has(run.status) || runBad.has(run.status));
  const good = finished.filter(run => runGood.has(run.status)).length;
  const sum = (key: 'created' | 'updated' | 'removed') => runs.reduce((total, run) => total + run[key], 0);
  const [created, updated, removed] = [sum('created'), sum('updated'), sum('removed')];
  const durations = runs.map(run => run.durationMs).filter((ms): ms is number => typeof ms === 'number');
  const label = (text: string) => paint(text.padEnd(9), { color: theme.muted });
  return [
    section('runs', width, theme, `${plural(runs.length, 'runs')} on this page, oldest first`),
    fitLine(
      label('outcomes') +
        strip +
        (finished.length
          ? paint(`   ${Math.round((good / finished.length) * 100)}% succeeded`, {
              color: good === finished.length ? theme.success : theme.warning,
              bold: true,
            })
          : ''),
      width,
    ),
    fitLine(
      label('pages') +
        (created + updated + removed
          ? stackedBar(
              [
                { value: created, color: theme.success },
                { value: updated, color: theme.highlight },
                { value: removed, color: theme.error },
              ],
              16,
            ) + '  '
          : '') +
        paint(`+${created} created`, { color: theme.success }) +
        paint(`  ~${updated} updated`, { color: theme.highlight }) +
        paint(`  −${removed} removed`, { color: removed ? theme.error : theme.muted }),
      width,
    ),
    ...(durations.length
      ? [
          fitLine(
            label('took') +
              paint(
                `typically ${formatDuration(durations.sort((a, b) => a - b)[Math.floor(durations.length / 2)]!)} · longest ${formatDuration(Math.max(...durations))}`,
                { color: theme.secondary },
              ),
            width,
          ),
        ]
      : []),
  ];
}

/** A connected account as the accounts panel reads it. */
export interface Linked {
  app: string;
  /** `good` works, `attention` needs reauthorizing, `waiting` is mid sign-in, `broken` failed or was revoked. */
  health: 'good' | 'attention' | 'waiting' | 'broken';
  connectedAt?: string | null;
}

const linkedOrder = ['good', 'waiting', 'attention', 'broken'] as const;
const linkedLabel = { good: 'working', waiting: 'signing in', attention: 'to reauthorize', broken: 'broken' };

/**
 * A scope's accounts at a glance: how many work and how many need you, which apps they reach,
 * and the newest connection. Says nothing without accounts.
 */
export function accountsPanel(accounts: Linked[], width: number, theme: Theme): string[] {
  if (!accounts.length || width < 50) return [];
  const color = { good: theme.success, waiting: theme.warning, attention: theme.warning, broken: theme.error };
  const counts = linkedOrder
    .map(health => [health, accounts.filter(account => account.health === health).length] as const)
    .filter(([, count]) => count);
  const bar = stackedBar(
    counts.map(([health, count]) => ({ value: count, color: color[health] })),
    Math.min(20, Math.max(8, accounts.length * 4)),
  );
  const parts = counts
    .map(([health, count]) => paint(`● ${count} ${linkedLabel[health]}`, { color: color[health] }))
    .join('  ');
  const label = (text: string) => paint(text.padEnd(8), { color: theme.muted });
  const apps = legend(
    tally(accounts, account => account.app),
    theme,
    width - 10,
  );
  const needs = accounts.filter(account => account.health === 'attention' || account.health === 'broken').length;
  const newest = accounts
    .map(account => account.connectedAt)
    .filter((at): at is string => Boolean(at))
    .sort()
    .at(-1);
  const mood = needs
    ? paint(`! ${plural(needs, 'accounts')} need${needs === 1 ? 's' : ''} you: c reconnects`, {
        color: theme.warning,
        bold: true,
      })
    : paint(`✦ every account is working`, { color: theme.success });
  return [
    section('accounts', width, theme, plural(accounts.length, 'accounts')),
    fitLine(`${label('status')}${bar}  ${parts}`, width),
    fitLine(`${label('apps')}${apps}`, width),
    fitLine(
      `${label('state')}${mood}${newest ? paint(`  · newest ${formatAgo(newest)}`, { color: theme.muted }) : ''}`,
      width,
    ),
  ];
}
