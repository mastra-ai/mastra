// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
  { id: 'b', lane: 'deep', start: 0.2, end: 0.7, fill: 'hatched', broken: true },
  { id: 'c', lane: 'rem', start: 0.7, end: 1, marker: 'pulse' },
];

function Chart({
  active,
  onScrub,
  tooltip,
}: {
  active?: string;
  onScrub?: (segment: string | undefined) => void;
  tooltip?: (at: number, segment: HypnogramSegment | undefined) => string;
}) {
  return (
    <Hypnogram lanes={lanes} segments={segments} active={active}>
      <HypnogramLaneLabels>{lane => <span>{lane.id}</span>}</HypnogramLaneLabels>
      <HypnogramPlot data-testid="plot" tabIndex={0} onScrub={onScrub} tooltip={tooltip} />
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
    expect(screen.getByText('Parked')).toBeTruthy();
    // Three containers; three blocks, the broken one in two pieces with a break mark; two bands, each with its own gradient.
    expect(container.querySelectorAll('[data-testid="plot"] svg > g > path[fill="currentColor"]')).toHaveLength(3);
    expect(container.querySelectorAll('[data-testid="plot"] svg > g > g > rect')).toHaveLength(4);
    expect(container.querySelectorAll('[data-testid="plot"] svg > g > g > path')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="plot"] linearGradient')).toHaveLength(2);
  });

  it('fills a hatched segment with its own pattern, behind an id a url() can reach', () => {
    const { container } = render(<Chart />);
    const hatched = container.querySelector('[data-testid="plot"] svg > g > g:nth-of-type(2) > rect');
    const fill = hatched?.getAttribute('fill') ?? '';

    expect(fill).toMatch(/^url\(#[\w-]+\)$/);
    expect(container.querySelector(fill.slice(4, -1))?.tagName).toBe('pattern');
  });

  it('dims everything but the active segment and its container, and lights up its lane', () => {
    const { container, rerender } = render(<Chart />);
    expect(container.querySelector('[data-hypnogram-lane-highlight]')).toBeNull();

    rerender(<Chart active="b" />);
    const blocks = [...container.querySelectorAll('[data-testid="plot"] svg > g > g')];
    const shells = [...container.querySelectorAll('[data-testid="plot"] svg > g > path[fill="currentColor"]')];
    const bands = [...container.querySelectorAll('[data-testid="plot"] svg > g > path[fill^="url"]')];
    const dim = (element: Element) => element.closest('[data-dimmed]') !== null;

    expect(blocks.map(block => block.classList.contains('opacity-30'))).toEqual([true, false, true]);
    expect(shells.filter(shell => !dim(shell))).toHaveLength(1);
    expect(bands.map(dim)).toEqual([true, true]);
    // Lane "deep" is the third row.
    expect((container.querySelector('[data-hypnogram-lane-highlight]') as HTMLElement).style.top).toBe('56px');
  });

  it('shows a tooltip at the pointer with what the host says is there', () => {
    const tooltip = vi.fn((at: number, segment: HypnogramSegment | undefined) => `${segment?.id} @ ${at.toFixed(2)}`);
    render(<Chart tooltip={tooltip} />);
    const plot = screen.getByTestId('plot');

    expect(screen.queryByText(/@/)).toBeNull();
    fireEvent.pointerMove(plot, { clientX: 200 });
    expect(screen.getByText('b @ 0.50').style.left).toBe('200px');
    fireEvent.pointerLeave(plot);
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it('shows the tooltip beside the active segment while stepping with the keys, at its start', () => {
    const tooltip = (at: number, segment: HypnogramSegment | undefined) => `${segment?.id} @ ${at.toFixed(2)}`;
    render(<Chart active="b" tooltip={tooltip} />);
    const plot = screen.getByTestId('plot');

    fireEvent.focus(plot);
    fireEvent.keyDown(plot, { key: 'ArrowLeft' });
    expect(screen.getByText('b @ 0.20')).toBeTruthy();

    // A click that leaves no keyboard focus hands back to the pointer: the tooltip doesn't linger once it leaves.
    fireEvent.pointerDown(plot);
    expect(screen.queryByText(/@/)).toBeNull();
    fireEvent.keyDown(plot, { key: 'ArrowRight' });
    fireEvent.blur(plot);
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it('moves the tooltip to the selected segment when a key is pressed with the pointer still on the plot', () => {
    const tooltip = (at: number, segment: HypnogramSegment | undefined) => `${segment?.id} @ ${at.toFixed(2)}`;
    const { rerender } = render(<Chart tooltip={tooltip} />);
    const plot = screen.getByTestId('plot');

    fireEvent.pointerMove(plot, { clientX: 200 });
    expect(screen.getByText('b @ 0.50')).toBeTruthy();
    // The host moves its selection on the key, as a slider does; the pointer hasn't moved.
    rerender(<Chart active="c" tooltip={tooltip} />);
    fireEvent.keyDown(plot, { key: 'ArrowRight' });

    expect(screen.getByText('c @ 0.70')).toBeTruthy();
    expect(screen.queryByText('b @ 0.50')).toBeNull();
  });

  it('marks keyboard focus with a solid line where the active segment starts, for as long as the plot has it', async () => {
    const user = userEvent.setup();
    const tooltip = (at: number, segment: HypnogramSegment | undefined) => `${segment?.id} @ ${at.toFixed(2)}`;
    const { container } = render(<Chart active="b" tooltip={tooltip} />);
    const plot = screen.getByTestId('plot');
    const caret = () => container.querySelector('[data-hypnogram-caret]');
    const cursor = () => container.querySelector('line[stroke-dasharray]');

    fireEvent.pointerMove(plot, { clientX: 200 });
    expect(screen.getByText('b @ 0.50')).toBeTruthy();
    expect(cursor()).not.toBeNull();
    expect(caret()).toBeNull();

    await user.tab();
    expect(document.activeElement).toBe(plot);
    // Focus takes over from the resting pointer: the tooltip reads the segment's start, beside a solid line there.
    const label = screen.getByText('b @ 0.20');
    expect(Number(caret()?.getAttribute('x1'))).toBe(Number.parseFloat(label.style.left));
    expect(cursor()).toBeNull();
    expect(screen.queryByText('b @ 0.50')).toBeNull();

    // The pointer gets its tooltip and dashed line back as it moves, and the focus line stays where it was.
    const focusAt = caret()?.getAttribute('x1');
    fireEvent.pointerMove(plot, { clientX: 300 });
    expect(screen.getByText('c @ 0.75')).toBeTruthy();
    expect(cursor()?.getAttribute('x1')).toBe('300');
    expect(caret()?.getAttribute('x1')).toBe(focusAt);
    fireEvent.pointerLeave(plot);
    expect(caret()?.getAttribute('x1')).toBe(focusAt);
    expect(screen.getByText('b @ 0.20')).toBeTruthy();

    await user.tab();
    expect(caret()).toBeNull();
    expect(screen.queryByText(/@/)).toBeNull();
  });

  it('marks keyboard focus at the start of the plot while no segment is active', async () => {
    const user = userEvent.setup();
    const { container } = render(<Chart />);

    await user.tab();
    expect(document.activeElement).toBe(screen.getByTestId('plot'));
    expect(container.querySelector('[data-hypnogram-caret]')?.getAttribute('x1')).toBe('2');

    await user.tab();
    expect(container.querySelector('[data-hypnogram-caret]')).toBeNull();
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
