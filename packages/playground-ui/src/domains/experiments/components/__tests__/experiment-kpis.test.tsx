// @vitest-environment jsdom
import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ExperimentKpis } from '../experiment-kpis';
import { experimentTotalsUsage } from './fixtures/experiment-item-usage';
import { experimentMetrics } from './fixtures/experiment-metrics';
import { kpiScoresByItemId } from './fixtures/experiment-scores';
import { completedExperiment, runningExperiment } from './fixtures/experiments';

/** The KPIs as a host composes them: each card picks its skeleton until its records are there. */
function HostKpis({
  experiment,
  supportsMetrics,
  usage,
}: {
  experiment: DatasetExperiment;
  supportsMetrics: boolean;
  usage?: ExperimentItemUsage;
}) {
  // Usage is only read once the run is over, so an in-progress run keeps its cards loading.
  const isSettled = experiment.status === 'completed' || experiment.status === 'failed';
  const settledUsage = isSettled ? usage : undefined;
  return (
    <ExperimentKpis>
      {supportsMetrics &&
        (settledUsage ? <ExperimentKpis.Cost usage={settledUsage} /> : <ExperimentKpis.CostSkeleton />)}
      <ExperimentKpis.RunDuration
        experiment={experiment}
        avgItemDurationMs={supportsMetrics ? (experimentMetrics.avgAgentDurationMs ?? undefined) : undefined}
      />
      {supportsMetrics &&
        (settledUsage ? <ExperimentKpis.Tokens usage={settledUsage} /> : <ExperimentKpis.TokensSkeleton />)}
      <ExperimentKpis.AvgScore scoresByItemId={kpiScoresByItemId} />
    </ExperimentKpis>
  );
}

describe('ExperimentKpis', () => {
  afterEach(cleanup);

  it('shows the overall average and wall-clock duration of a completed run', () => {
    render(<HostKpis experiment={completedExperiment} supportsMetrics={false} />);

    expect(screen.getByText('0.833')).toBeDefined();
    expect(screen.getByText('across all scorers')).toBeDefined();
    expect(screen.getByText('Run duration')).toBeDefined();
    expect(screen.getByText('5m')).toBeDefined();
  });

  describe('when the host has the usage and the metrics', () => {
    const renderWithMetrics = () =>
      render(<HostKpis experiment={completedExperiment} supportsMetrics usage={experimentTotalsUsage} />);

    it.each([
      ['shows the total cost in fractional cents', '$0.012'],
      ['shows the average duration per item under the run duration', '1.85s avg per item'],
      ['shows the total token count', '12,400'],
    ] as const)('%s', (_title, input) => {
      renderWithMetrics();
      expect(screen.getByText(input)).toBeDefined();
    });

    it('splits the total tokens into input and output', () => {
      renderWithMetrics();
      expect(screen.getByText('9,900 in')).toBeDefined();
      expect(screen.getByText('2,500 out')).toBeDefined();
    });

    it('leads with cost, duration and tokens', () => {
      renderWithMetrics();
      const labels = screen.getAllByText(/^(Total cost|Run duration|Total tokens|Avg score)$/);
      expect(labels.map(label => label.textContent)).toEqual([
        'Total cost',
        'Run duration',
        'Total tokens',
        'Avg score',
      ]);
    });
  });

  describe('when the run is still in progress', () => {
    it('keeps the cost and token cards loading', () => {
      render(<HostKpis experiment={runningExperiment} supportsMetrics usage={experimentTotalsUsage} />);

      expect(screen.getByText('Total cost')).toBeDefined();
      expect(screen.getByText('Total tokens')).toBeDefined();
      expect(screen.queryByText('estimated')).toBeNull();
      expect(screen.queryByText('input + output')).toBeNull();
    });
  });

  describe('when the store cannot serve metrics', () => {
    const renderWithoutMetrics = () => render(<HostKpis experiment={completedExperiment} supportsMetrics={false} />);

    it('hides the cost and token cards', () => {
      renderWithoutMetrics();

      expect(screen.getByText('Avg score')).toBeDefined();
      expect(screen.queryByText('Total cost')).toBeNull();
      expect(screen.queryByText('Total tokens')).toBeNull();
    });

    it('shows when the run started under the run duration', () => {
      renderWithoutMetrics();

      expect(screen.getByText(/^started /)).toBeDefined();
      expect(screen.queryByText(/avg per item/)).toBeNull();
    });
  });

  describe('when the host is still loading the scores', () => {
    it('keeps the average score card loading', () => {
      render(
        <ExperimentKpis>
          <ExperimentKpis.AvgScoreSkeleton />
        </ExperimentKpis>,
      );

      expect(screen.getByText('Avg score')).toBeDefined();
      expect(screen.queryByText('no scores')).toBeNull();
    });
  });
});
