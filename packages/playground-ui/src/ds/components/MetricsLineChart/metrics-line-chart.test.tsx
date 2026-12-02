// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MetricsLineChart } from './metrics-line-chart';
import { useFixedChartSize } from '@/test/chart-size';

// Seven hourly buckets over a 700px plot with no y-axis. Both series go quiet at 2 AM and 4 AM,
// which leaves the 3 AM reading on its own.
const values = [120, 140, null, 180, undefined, 160, 150];
const data = values.map((p50, i) => ({ time: `${i} AM`, tsMs: i * 3_600_000, p50, p95: p50 && p50 * 3 }));
const series = [
  { dataKey: 'p50', label: 'P50', color: 'blue' },
  { dataKey: 'p95', label: 'P95', color: 'purple', dashed: true },
];

const renderChart = (props: Partial<Parameters<typeof MetricsLineChart>[0]> = {}) => {
  const view = render(<MetricsLineChart data={data} series={series} showYAxis={false} showLegend={false} {...props} />);
  const wrapper = view.container.querySelector('.recharts-wrapper');
  if (!wrapper) throw new Error('chart did not render');
  return { ...view, wrapper };
};

/** The separate runs each series' line is drawn in: one `M` (move to) per run. */
const runs = (container: HTMLElement, color: string) => {
  const line = container.querySelector(`path[stroke="${color}"][d]`);
  if (!line) throw new Error(`no line drawn in ${color}`);
  return line.getAttribute('d')?.match(/M/g)?.length;
};

const isolatedDots = (container: HTMLElement) => container.querySelectorAll('[data-slot="chart-isolated-dot"]');

describe('MetricsLineChart gaps', () => {
  useFixedChartSize(700, 300);

  it('draws straight across missing values by default', () => {
    const { container } = renderChart();

    expect(runs(container, 'blue')).toBe(1);
    expect(runs(container, 'purple')).toBe(1);
    expect(isolatedDots(container)).toHaveLength(0);
  });

  it('breaks each line and its fill at a missing value with showGaps', () => {
    const { container } = renderChart({ showGaps: true });

    // 0–1 AM, the lone 3 AM reading, 5–6 AM.
    expect(runs(container, 'blue')).toBe(3);
    expect(runs(container, 'purple')).toBe(3);
    const fill = container.querySelector('path[fill^="url("]');
    expect(fill?.getAttribute('d')?.match(/M/g)).toHaveLength(3);
  });

  it('keeps a reading between two gaps visible as a dot, one per series', () => {
    const { container } = renderChart({ showGaps: true });

    const dots = [...isolatedDots(container)];
    expect(dots.map(dot => dot.getAttribute('fill'))).toEqual(['blue', 'purple']);
    // Both sit on the 3 AM bucket.
    expect(new Set(dots.map(dot => dot.getAttribute('cx'))).size).toBe(1);
  });

  it('finds the lone reading for a nested data key too', () => {
    const nested = data.map(row => ({ ...row, latency: { p50: row.p50 } }));
    const { container } = renderChart({
      showGaps: true,
      data: nested,
      series: [{ dataKey: 'latency.p50', label: 'P50', color: 'blue' }],
    });

    expect([...isolatedDots(container)].map(dot => dot.getAttribute('fill'))).toEqual(['blue']);
  });

  it('finds the lone reading for a bracket data key too', () => {
    const indexed = data.map(row => ({ ...row, readings: [{ p50: row.p50 }] }));
    const { container } = renderChart({
      showGaps: true,
      data: indexed,
      series: [{ dataKey: 'readings[0].p50', label: 'P50', color: 'blue' }],
    });

    expect([...isolatedDots(container)].map(dot => dot.getAttribute('fill'))).toEqual(['blue']);
  });

  it('keeps default dots as on main for a nested data key', () => {
    const nested = data.map(row => ({ ...row, latency: { p50: row.p50 } }));
    const { container } = renderChart({
      data: nested,
      series: [{ dataKey: 'latency.p50', label: 'P50', color: 'blue' }],
    });

    // Main's sparse check reads the key literally, so a nested series counts as sparse and every
    // reading gets a plain dot (5 of the 7 buckets have one). Gap mode is what changes that.
    expect(container.querySelectorAll('circle.recharts-dot')).toHaveLength(5);
    expect(isolatedDots(container)).toHaveLength(0);
  });

  it('shows a dash in the tooltip for a missing bucket', async () => {
    const { wrapper } = renderChart({ showGaps: true });

    // The 2 AM bucket's column, 100px wide.
    fireEvent.mouseMove(wrapper, { clientX: 250, clientY: 20 });
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));

    const tooltip = document.body.querySelector('[data-slot="chart-tooltip-portal"]');
    expect(tooltip?.textContent).toContain('2 AM');
    expect(tooltip?.textContent).toContain('—');
  });
});
