// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { MovesGraph } from './moves-graph';
import type { MovesGraphPhase } from './moves-graph-model';
import { PhasesPanel } from './phases-panel';
import { useFixedChartSize } from '@/test/chart-size';

const MINUTE = 60_000;
const now = Date.parse('2026-12-04T14:00:00Z');
const at = (minutesAgo: number) => new Date(now - minutesAgo * MINUTE).toISOString();

const phases: MovesGraphPhase[] = [
  { id: 'intake', name: 'Intake' },
  { id: 'planning', name: 'Planning', working: true },
  { id: 'execute', name: 'Building', working: true },
];
// Sent back once: Planning holds two stays, which fold into one bar.
const history = [
  { stage: 'intake', enteredAt: at(120), exitedAt: at(60) },
  { stage: 'planning', enteredAt: at(60), exitedAt: at(40) },
  { stage: 'execute', enteredAt: at(40), exitedAt: at(20) },
  { stage: 'planning', enteredAt: at(20), exitedAt: null },
];

function renderPhases() {
  render(
    <PhasesPanel history={history} phases={phases} now={now}>
      <MovesGraph history={history} phases={phases} now={now} />
    </PhasesPanel>,
  );
  return screen.getByRole('region', { name: 'Phases' });
}

describe('PhasesPanel', () => {
  useFixedChartSize(400, 80);
  afterEach(() => cleanup());

  it('opens on the graph, folds to a row with the time the card took, and opens again', async () => {
    const user = userEvent.setup();
    const panel = renderPhases();
    const toggle = within(panel).getByRole('button', { name: 'Phases 2h' });
    expect(within(panel).getByRole('slider', { name: 'Moves' })).toBeTruthy();

    await user.click(toggle);
    await waitFor(() => expect(within(panel).queryByRole('slider', { name: 'Moves' })).toBeNull());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(within(panel).getByText('2h')).toBeTruthy();

    await user.click(toggle);
    expect(await within(panel).findByRole('slider', { name: 'Moves' })).toBeTruthy();
  });

  it('draws a bar per phase as wide as the time spent in it, however often the card came back', () => {
    const panel = renderPhases();
    const bars = Array.from(panel.querySelectorAll<HTMLElement>('[data-phase]'));
    const widest = Math.max(...bars.map(bar => Number(bar.style.flexGrow)));
    expect(bars.map(bar => [bar.dataset.phase, Number((Number(bar.style.flexGrow) / widest).toFixed(2))])).toEqual([
      ['intake', 1],
      ['planning', 0.67],
      ['execute', 0.33],
    ]);
  });
});
