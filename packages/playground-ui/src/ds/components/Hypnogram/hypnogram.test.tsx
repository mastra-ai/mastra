// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  Hypnogram,
  HypnogramAxis,
  HypnogramLaneLabels,
  HypnogramLegend,
  HypnogramLegendItem,
  HypnogramPlot,
} from './hypnogram';
import type { HypnogramSegment } from './hypnogram-types';
import { useFixedChartSize } from '@/test/chart-size';

const lanes = [{ id: 'awake' }, { id: 'rem' }, { id: 'deep' }];
const segments: HypnogramSegment[] = [
  { id: 'a', lane: 'awake', start: 0, end: 0.2, className: 'text-chart-orange' },
  { id: 'b', lane: 'deep', start: 0.2, end: 0.7, fill: 'hatched', caption: '6h 10m' },
  { id: 'c', lane: 'rem', start: 0.7, end: 1, marker: 'pulse' },
];

function Chart({ active, onScrub }: { active?: string; onScrub?: (segment: string | undefined) => void }) {
  return (
    <Hypnogram lanes={lanes} segments={segments} active={active}>
      <HypnogramLaneLabels>{lane => <span>{lane.id}</span>}</HypnogramLaneLabels>
      <HypnogramPlot data-testid="plot" onScrub={onScrub} />
      <HypnogramAxis ticks={[{ at: 0.5, label: '02:00' }]} />
      <HypnogramLegend>
        <HypnogramLegendItem fill="hatched">Parked</HypnogramLegendItem>
      </HypnogramLegend>
    </Hypnogram>
  );
}

describe('Hypnogram', () => {
  useFixedChartSize(400, 84);
  afterEach(() => cleanup());

  it('draws a block per segment, a container per run and a band per move', () => {
    const { container } = render(<Chart />);

    expect(screen.getByText('awake')).toBeTruthy();
    expect(screen.getByText('02:00')).toBeTruthy();
    expect(screen.getByText('6h 10m')).toBeTruthy();
    expect(screen.getByText('Parked')).toBeTruthy();
    // Three containers and three blocks; two bands, each with its own gradient.
    expect(container.querySelectorAll('[data-testid="plot"] svg > g > rect')).toHaveLength(3);
    expect(container.querySelectorAll('[data-testid="plot"] svg > g > g > rect')).toHaveLength(3);
    expect(container.querySelectorAll('[data-testid="plot"] linearGradient')).toHaveLength(2);
  });

  it('fills a hatched segment with its own pattern, behind an id a url() can reach', () => {
    const { container } = render(<Chart />);
    const hatched = container.querySelector('[data-testid="plot"] svg > g > g:nth-of-type(2) > rect');
    const fill = hatched?.getAttribute('fill') ?? '';

    expect(fill).toMatch(/^url\(#[\w-]+\)$/);
    expect(container.querySelector(fill.slice(4, -1))?.tagName).toBe('pattern');
  });

  it('dims everything but the active segment and what joins it', () => {
    const { container } = render(<Chart active="a" />);
    const blocks = [...container.querySelectorAll('[data-testid="plot"] svg > g > g')];
    const bands = [...container.querySelectorAll('[data-testid="plot"] svg > g > path')];

    expect(blocks.map(block => block.classList.contains('opacity-30'))).toEqual([false, true, true]);
    expect(bands.map(band => band.classList.contains('opacity-30'))).toEqual([false, true]);
  });

  it('reports the segment under the pointer while scrubbing', () => {
    const onScrub = vi.fn();
    render(<Chart onScrub={onScrub} />);
    const plot = screen.getByTestId('plot');

    fireEvent.pointerMove(plot, { clientX: 200 });
    fireEvent.pointerMove(plot, { clientX: 390 });
    fireEvent.pointerLeave(plot);

    expect(onScrub.mock.calls).toEqual([['b'], ['c'], [undefined]]);
  });
});
