// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { MovesGraph } from './moves-graph';
import type { MovesGraphEntry, MovesGraphPhase } from './moves-graph-model';
import { useFixedChartSize } from '@/test/chart-size';

const MINUTE = 60_000;
const now = Date.parse('2026-12-04T14:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * MINUTE).toISOString();

const phases: MovesGraphPhase[] = [
  { id: 'intake', name: 'Intake' },
  { id: 'planning', name: 'Planning', working: true },
];
// Half an hour parked in Intake, then half an hour (and counting) with an agent in Planning.
const history: MovesGraphEntry[] = [
  { stage: 'intake', enteredAt: at(60), exitedAt: at(30) },
  { stage: 'planning', enteredAt: at(30), exitedAt: null },
];

describe('MovesGraph', () => {
  useFixedChartSize(400, 56);
  afterEach(() => cleanup());

  it('shows the chart alone, with no heading, readout or key around it', () => {
    render(<MovesGraph history={history} phases={phases} now={now} />);

    expect(screen.getByRole('slider', { name: 'Moves' })).toBeTruthy();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByText(/^Since /)).toBeNull();
    expect(screen.queryByText('Agent working')).toBeNull();
    expect(screen.queryByText('Parked, no agent')).toBeNull();
  });

  it('names the hovered stay, how long it lasted and whether an agent worked it', () => {
    render(<MovesGraph history={history} phases={phases} now={now} />);
    const plot = screen.getByRole('slider', { name: 'Moves' });

    fireEvent.pointerMove(plot, { clientX: 60, clientY: 14 });
    const parked = screen.getByText('Parked, no agent').closest('[data-slot="chart-tooltip"]')?.textContent;
    expect(parked).toContain('Intake');
    expect(parked).toContain('30m');

    fireEvent.pointerMove(plot, { clientX: 340, clientY: 42 });
    const working = screen.getByText('Agent working').closest('[data-slot="chart-tooltip"]')?.textContent;
    expect(working).toContain('Planning');
    expect(working).toContain('30m so far');
    expect(screen.queryByText('Parked, no agent')).toBeNull();

    fireEvent.pointerLeave(plot);
    expect(screen.queryByText('Agent working')).toBeNull();
  });

  it("marks the hovered stay as the selection when tabbing in, with a line apart from the pointer's", async () => {
    const user = userEvent.setup();
    const { container } = render(<MovesGraph history={history} phases={phases} now={now} />);
    const plot = screen.getByRole('slider', { name: 'Moves' });

    fireEvent.pointerMove(plot, { clientX: 60, clientY: 14 });
    expect(container.querySelector('[data-hypnogram-caret]')).toBeNull();

    await user.tab();
    expect(document.activeElement).toBe(plot);
    expect(container.querySelector('[data-hypnogram-caret]')).not.toBeNull();
    expect(container.querySelector('line[stroke-dasharray]')).toBeNull();
    expect(screen.getByText('Parked, no agent').closest('[data-slot="chart-tooltip"]')?.textContent).toContain(
      'Intake',
    );
    expect(plot.getAttribute('aria-valuetext')).toMatch(/^Intake, 30m, entered .+, Parked, no agent$/);

    await user.keyboard('{ArrowRight}');
    expect(screen.getByText('Agent working').closest('[data-slot="chart-tooltip"]')?.textContent).toContain('Planning');

    // Moving the pointer selects the stay under it, and the focus line follows to that stay's start.
    const planningAt = container.querySelector('[data-hypnogram-caret]')?.getAttribute('x1');
    fireEvent.pointerMove(plot, { clientX: 60, clientY: 14 });
    expect(container.querySelector('line[stroke-dasharray]')).not.toBeNull();
    expect(container.querySelector('[data-hypnogram-caret]')).not.toBeNull();
    expect(container.querySelector('[data-hypnogram-caret]')?.getAttribute('x1')).not.toBe(planningAt);
    expect(plot.getAttribute('aria-valuetext')).toMatch(/^Intake, /);
  });

  it('follows the arrow keys from a hovered stay, in the tooltip and for screen readers', () => {
    render(<MovesGraph history={history} phases={phases} now={now} />);
    const plot = screen.getByRole('slider', { name: 'Moves' });

    fireEvent.pointerMove(plot, { clientX: 60, clientY: 14 });
    expect(screen.getByText('Parked, no agent')).toBeTruthy();
    fireEvent.keyDown(plot, { key: 'ArrowRight' });

    const tooltip = screen.getByText('Agent working').closest('[data-slot="chart-tooltip"]')?.textContent;
    expect(tooltip).toContain('Planning');
    expect(screen.queryByText('Parked, no agent')).toBeNull();
    expect(plot.getAttribute('aria-valuetext')).toMatch(/^Planning, 30m so far, entered .+, Agent working$/);

    fireEvent.keyDown(plot, { key: 'Home' });
    expect(plot.getAttribute('aria-valuetext')).toMatch(/^Intake, 30m, entered .+, Parked, no agent$/);
  });
});
