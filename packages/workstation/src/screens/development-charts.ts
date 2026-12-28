import type { PlatformDataset } from '@mastra/platform';
import { columnChart, meter, percentile, pill, stackedBar } from '../components/charts.js';
import { fitLine, paint } from '../components/style.js';
import { safeText } from '../conversation.js';
import { formatDuration } from '../format.js';
import type { Theme } from '../theme.js';
import type { Gauge } from './infrastructure.js';
import { section } from './observability-charts.js';

export type Experiment = Awaited<ReturnType<PlatformDataset['listExperiments']>>['experiments'][number];
export type ExperimentResult = Awaited<ReturnType<PlatformDataset['listExperimentResults']>>['results'][number];

const time = (value: Date | string | null | undefined) =>
  value ? (value instanceof Date ? value.getTime() : Date.parse(value)) : undefined;

/** Items that finished, passed or not: the pass rate's denominator. */
const finished = (experiment: Experiment) => experiment.succeededCount + experiment.failedCount;

/** Share of finished items that passed, or undefined before any finished. */
export function passRate(experiment: Experiment): number | undefined {
  const done = finished(experiment);
  return done > 0 ? experiment.succeededCount / done : undefined;
}

/** Green when nearly everything passed, amber in the middle, red when most failed. */
export const rateColor = (rate: number, theme: Theme) =>
  rate >= 0.9 ? theme.success : rate >= 0.6 ? theme.warning : theme.error;

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

/** Passed, failed, skipped and not yet run, as a bar the width of the column. */
export function experimentGauge(experiment: Experiment): Gauge {
  const left = Math.max(
    0,
    experiment.totalItems - experiment.succeededCount - experiment.failedCount - experiment.skippedCount,
  );
  return {
    scale: 'share',
    segments: [
      { value: experiment.succeededCount, tone: 'success' },
      { value: experiment.failedCount, tone: 'error' },
      { value: experiment.skippedCount, tone: 'muted' },
      { value: left, tone: 'borderMuted' },
    ],
  };
}

/** How long a result took, as a bar against the slowest result on the page. */
export function resultGauge(result: ExperimentResult): Gauge | undefined {
  const took = elapsed(result);
  return took === undefined
    ? undefined
    : { scale: 'size', segments: [{ value: took, tone: result.error ? 'error' : 'highlight' }] };
}

export function elapsed(result: ExperimentResult): number | undefined {
  const start = time(result.startedAt);
  const end = time(result.completedAt);
  return start !== undefined && end !== undefined && Number.isFinite(end - start)
    ? Math.max(0, end - start)
    : undefined;
}

/** The experiment that ran just before this one, among those loaded. */
export function previousExperiment(experiment: Experiment, experiments: Experiment[]): Experiment | undefined {
  const at = time(experiment.startedAt ?? experiment.createdAt);
  if (at === undefined) return undefined;
  return experiments
    .filter(other => other.id !== experiment.id && passRate(other) !== undefined)
    .map(other => ({ other, at: time(other.startedAt ?? other.createdAt) }))
    .filter((entry): entry is { other: Experiment; at: number } => entry.at !== undefined && entry.at < at)
    .sort((a, b) => b.at - a.at)[0]?.other;
}

/** `▲ 12 pts` or `▼ 3 pts` against another pass rate, colored by direction. */
function delta(rate: number, before: number, theme: Theme): string {
  const points = Math.round((rate - before) * 100);
  if (points === 0) return paint('= same as', { color: theme.muted });
  return paint(`${points > 0 ? '▲' : '▼'} ${Math.abs(points)} pts vs`, {
    color: points > 0 ? theme.success : theme.error,
    bold: true,
  });
}

/**
 * The experiment, big: its pass rate as a meter, the split of its items, and how it moved against
 * the experiment run before it. A clean sweep gets a little celebration.
 */
export function experimentHero(
  experiment: Experiment,
  experiments: Experiment[],
  width: number,
  theme: Theme,
): string[] {
  const rate = passRate(experiment);
  const meterWidth = Math.max(8, Math.min(32, width - 18));
  const lines: string[] = [];
  if (rate === undefined) {
    lines.push(
      paint('○ '.padEnd(2), { color: theme.muted }) +
        paint(
          experiment.status === 'running' || experiment.status === 'pending'
            ? 'waiting for the first result'
            : 'no finished items',
          {
            color: theme.muted,
          },
        ),
    );
  } else {
    lines.push(
      meter(rate, meterWidth, rateColor(rate, theme), theme.borderMuted) +
        '  ' +
        paint(percent(rate), { color: rateColor(rate, theme), bold: true }) +
        paint(' passed', { color: theme.secondary }),
    );
  }
  const left = Math.max(
    0,
    experiment.totalItems - experiment.succeededCount - experiment.failedCount - experiment.skippedCount,
  );
  lines.push(
    [
      paint(`✓ ${experiment.succeededCount}`, { color: theme.success }),
      paint(`✕ ${experiment.failedCount}`, { color: experiment.failedCount ? theme.error : theme.muted }),
      experiment.skippedCount ? paint(`↷ ${experiment.skippedCount} skipped`, { color: theme.muted }) : '',
      left ? paint(`◌ ${left} to go`, { color: theme.warning }) : '',
      paint(`of ${experiment.totalItems}`, { color: theme.muted }),
    ]
      .filter(Boolean)
      .join('  '),
  );
  const before = previousExperiment(experiment, experiments);
  const beforeRate = before && passRate(before);
  if (rate !== undefined && before && beforeRate !== undefined) {
    lines.push(
      `${delta(rate, beforeRate, theme)} ${paint(safeText(before.name ?? before.id), { color: theme.secondary })} ${paint(`(${percent(beforeRate)})`, { color: theme.muted })}`,
    );
  }
  if (rate === 1 && experiment.status === 'completed' && experiment.totalItems > 0) {
    lines.push(paint('✦ clean sweep — every item passed', { color: theme.success, bold: true }));
  }
  return lines.map(line => fitLine(line, width));
}

/**
 * The dataset's experiments over time: one column per experiment, oldest first, as tall as its
 * pass rate and colored by it, with the best run and the latest change beside it.
 */
export function experimentsPanel(experiments: Experiment[], width: number, theme: Theme): string[] {
  const rated = experiments
    .map(experiment => ({
      experiment,
      rate: passRate(experiment),
      at: time(experiment.startedAt ?? experiment.createdAt),
    }))
    .filter(
      (entry): entry is { experiment: Experiment; rate: number; at: number | undefined } => entry.rate !== undefined,
    )
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  if (!rated.length) return [];
  // Two cells per experiment with a gap, so few experiments still read as columns.
  const room = Math.max(8, Math.min(40, Math.floor(width * 0.35)));
  const shown = rated.slice(-Math.floor(room / 3));
  const chart = columnChart(
    shown.flatMap(entry => {
      const column = [{ value: Math.max(0.02, entry.rate), color: rateColor(entry.rate, theme) }];
      return [column, column, []];
    }),
    3,
    theme.borderMuted,
    1,
  ).map(line => line.replace(/·/g, ' '));
  const scale = ['100%', '', '  0%'].map(text => paint(text.padStart(4), { color: theme.muted }));
  const best = rated.reduce((top, entry) => (entry.rate > top.rate ? entry : top));
  const latest = rated.at(-1)!;
  const previous = rated.at(-2);
  const total = experiments.reduce((sum, experiment) => sum + finished(experiment), 0);
  const passed = experiments.reduce((sum, experiment) => sum + experiment.succeededCount, 0);
  const label = (text: string) => paint(text.padEnd(8), { color: theme.muted });
  const name = (experiment: Experiment) => paint(safeText(experiment.name ?? experiment.id), { color: theme.text });
  const side = [
    label('best') +
      paint(percent(best.rate), { color: rateColor(best.rate, theme), bold: true }) +
      '  ' +
      name(best.experiment),
    label('latest') +
      paint(percent(latest.rate), { color: rateColor(latest.rate, theme), bold: true }) +
      '  ' +
      name(latest.experiment) +
      (previous
        ? `  ${delta(latest.rate, previous.rate, theme)} ${paint('the run before', { color: theme.muted })}`
        : ''),
    label('overall') +
      stackedBar(
        [
          { value: passed, color: theme.success },
          { value: total - passed, color: theme.error },
        ],
        12,
      ) +
      paint(`  ${passed} of ${total} items passed`, { color: theme.secondary }),
  ];
  return [
    section('pass rate', width, theme, `${rated.length} ${rated.length === 1 ? 'run' : 'runs'}, oldest first`),
    ...chart.map((line, index) =>
      fitLine(`${scale[index]} ${paint('┤', { color: theme.borderMuted })}${line}   ${side[index] ?? ''}`, width),
    ),
  ];
}

/** One experiment's results: how many passed and how long they took, as a histogram of durations. */
export function resultsPanel(results: ExperimentResult[], width: number, theme: Theme): string[] {
  const durations = results.map(elapsed).filter((ms): ms is number => ms !== undefined);
  if (results.length < 2 || !durations.length) return [];
  const failed = results.filter(result => result.error).length;
  const ok = results.length - failed;
  const bins = Math.max(8, Math.min(32, Math.floor(width * 0.3)));
  const low = Math.min(...durations);
  const high = Math.max(...durations);
  const histogram = Array.from({ length: bins }, () => ({ ok: 0, failed: 0 }));
  for (const result of results) {
    const took = elapsed(result);
    if (took === undefined) continue;
    const index = high === low ? 0 : Math.min(bins - 1, Math.floor(((took - low) / (high - low)) * bins));
    histogram[index]![result.error ? 'failed' : 'ok']++;
  }
  const chart = columnChart(
    histogram.map(bin => [
      { value: bin.ok, color: theme.highlight },
      { value: bin.failed, color: theme.error },
    ]),
    3,
    theme.borderMuted,
  );
  const axis = paint(
    `${formatDuration(low)}`.padEnd(Math.max(0, bins - formatDuration(high).length)) + formatDuration(high),
    { color: theme.muted },
  );
  const label = (text: string) => paint(text.padEnd(9), { color: theme.muted });
  const side = [
    label('outcome') +
      stackedBar(
        [
          { value: ok, color: theme.success },
          { value: failed, color: theme.error },
        ],
        12,
      ) +
      paint(`  ✓ ${ok}`, { color: theme.success }) +
      paint(`  ✕ ${failed}`, { color: failed ? theme.error : theme.muted }),
    label('took') +
      paint(
        `p50 ${formatDuration(percentile(durations, 50)!)} · p95 ${formatDuration(percentile(durations, 95)!)} · max ${formatDuration(high)}`,
        { color: theme.secondary },
      ),
    failed
      ? paint(`✕ ${failed} failed on this page; their errors are in the details`, { color: theme.error })
      : paint('✦ every result on this page passed', { color: theme.success }),
  ];
  return [
    section('results', width, theme, `${results.length} on this page`),
    ...chart.map((line, index) => fitLine(`${line}   ${side[index] ?? ''}`, width)),
    fitLine(axis, width),
  ];
}

/** A result's time against the page's median, and a pill for its outcome. */
export function resultHero(
  result: ExperimentResult,
  results: ExperimentResult[],
  width: number,
  theme: Theme,
): string[] {
  const took = elapsed(result);
  const median = percentile(
    results.map(elapsed).filter((ms): ms is number => ms !== undefined),
    50,
  );
  const outcome = result.error ? pill('✕ failed', theme.error) : pill('✓ passed', theme.success);
  const speed =
    took === undefined
      ? ''
      : paint(`◷ ${formatDuration(took)}`, { color: theme.secondary }) +
        (median && results.length > 1
          ? paint(
              took > median * 1.5
                ? `  ${(took / median).toFixed(1)}× the median`
                : took < median / 1.5
                  ? `  ${(median / Math.max(1, took)).toFixed(1)}× faster than the median`
                  : '  about the median',
              { color: took > median * 1.5 ? theme.warning : theme.muted },
            )
          : '');
  return [fitLine(`${outcome}  ${speed}`, width)];
}
