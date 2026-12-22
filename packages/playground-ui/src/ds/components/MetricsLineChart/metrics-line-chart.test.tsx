// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MetricsLineChart } from './metrics-line-chart';
import type { MetricsLineChartProps } from './metrics-line-chart';
import { useFixedChartSize } from '@/test/chart-size';

// Four points over a 600px plot with no y-axis: they sit 200px apart, from one edge to the other.
const POINTS = [10, 200, 400, 590];
const data = ['1 PM', '2 PM', '3 PM', '4 PM'].map((label, i) => ({ label, ts: i * 3_600_000, runs: i + 1 }));
const series = [{ dataKey: 'runs', label: 'Runs', color: 'green' }];

const renderChart = (props: Partial<MetricsLineChartProps> = {}) => {
  const view = render(
    <MetricsLineChart data={data} series={series} xKey="label" timestampKey="ts" showYAxis={false} {...props} />,
  );
  const wrapper = view.container.querySelector('.recharts-wrapper');
  if (!wrapper) throw new Error('chart did not render');
  const band = () => view.container.querySelector('[data-slot="chart-drag-selection"]');
  return { ...view, wrapper, band };
};

const at = (point: number) => ({ clientX: POINTS[point], clientY: 20 });

/** Recharts applies pointer moves on the next animation frame. */
const moveTo = async (wrapper: Element, point: number) => {
  fireEvent.mouseMove(wrapper, at(point));
  await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
};

const drag = async (wrapper: Element, from: number, to: number) => {
  await moveTo(wrapper, from);
  fireEvent.mouseDown(wrapper, at(from));
  await moveTo(wrapper, to);
};

describe('MetricsLineChart range selection', () => {
  useFixedChartSize(600, 300);

  describe('when the chart takes onZoom', () => {
    describe('when the user drags across points', () => {
      it('reports the first and last point of the drag', async () => {
        const onZoom = vi.fn();
        const { wrapper } = renderChart({ onZoom });

        await drag(wrapper, 1, 3);
        fireEvent.mouseUp(wrapper, at(3));

        expect(onZoom).toHaveBeenCalledExactlyOnceWith({ start: 1, end: 3 });
      });

      it('orders the range when dragging right to left', async () => {
        const onZoom = vi.fn();
        const { wrapper } = renderChart({ onZoom });

        await drag(wrapper, 3, 0);
        fireEvent.mouseUp(wrapper, at(0));

        expect(onZoom).toHaveBeenCalledExactlyOnceWith({ start: 0, end: 3 });
      });

      it('shades the dragged points while dragging', async () => {
        const { wrapper, band } = renderChart({ onZoom: vi.fn() });

        await drag(wrapper, 1, 2);

        // Halfway to each neighbour: from 100px (between points 0 and 1) to 500px (between 2 and 3).
        expect(band()?.getAttribute('x')).toBe('100');
        expect(band()?.getAttribute('width')).toBe('400');
      });

      it('clears the shade on release', async () => {
        const { wrapper, band } = renderChart({ onZoom: vi.fn() });

        await drag(wrapper, 1, 2);
        fireEvent.mouseUp(wrapper, at(2));
        await act(() => new Promise(requestAnimationFrame));

        expect(band()).toBeNull();
      });

      it('still reports the range when the pointer is released outside the chart', async () => {
        const onZoom = vi.fn();
        const { wrapper } = renderChart({ onZoom });

        await drag(wrapper, 0, 2);
        fireEvent.mouseLeave(wrapper);
        fireEvent.mouseUp(window);

        expect(onZoom).toHaveBeenCalledExactlyOnceWith({ start: 0, end: 2 });
      });

      it('does not also click the bucket under the pointer', async () => {
        const onBucketClick = vi.fn();
        const { wrapper } = renderChart({ onZoom: vi.fn(), onBucketClick });

        await drag(wrapper, 0, 2);
        fireEvent.mouseUp(wrapper, at(2));
        fireEvent.click(wrapper, at(2));

        expect(onBucketClick).not.toHaveBeenCalled();
      });
    });

    // Recharts handles a move on the next animation frame by default: a quick release used to land
    // before it, dropping the range and opening the bucket under the pointer instead.
    describe('when the user releases before the next frame', () => {
      const quickDrag = async (wrapper: Element) => {
        await moveTo(wrapper, 1);
        fireEvent.mouseDown(wrapper, at(1));
        fireEvent.mouseMove(wrapper, at(3));
        fireEvent.mouseUp(wrapper, at(3));
        fireEvent.click(wrapper, at(3));
      };

      it('reports the whole drag', async () => {
        const onZoom = vi.fn();
        const { wrapper } = renderChart({ onZoom });

        await quickDrag(wrapper);

        expect(onZoom).toHaveBeenCalledExactlyOnceWith({ start: 1, end: 3 });
      });

      it('does not also click the bucket under the pointer', async () => {
        const onBucketClick = vi.fn();
        const { wrapper } = renderChart({ onZoom: vi.fn(), onBucketClick });

        await quickDrag(wrapper);

        expect(onBucketClick).not.toHaveBeenCalled();
      });
    });

    describe('when the user presses and releases on one point', () => {
      it('keeps the bucket click and reports no range', async () => {
        const onZoom = vi.fn();
        const onBucketClick = vi.fn();
        const { wrapper } = renderChart({ onZoom, onBucketClick });

        await moveTo(wrapper, 2);
        fireEvent.mouseDown(wrapper, at(2));
        fireEvent.mouseUp(wrapper, at(2));
        fireEvent.click(wrapper, at(2));

        expect(onZoom).not.toHaveBeenCalled();
        expect(onBucketClick).toHaveBeenCalledExactlyOnceWith(data[2], 2);
      });
    });
  });

  describe('when the chart takes no onZoom', () => {
    it('shows no selection while the user drags', async () => {
      const { wrapper, band } = renderChart();

      await drag(wrapper, 0, 3);

      expect(band()).toBeNull();
    });
  });
});
