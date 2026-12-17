// @vitest-environment jsdom
import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ExperimentKpis } from '../experiment-kpis';
import { experimentTotalsUsage } from './fixtures/experiment-item-usage';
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
        (settledUsage ? (
          <ExperimentKpis.Cost usage={settledUsage} targetType={experiment.targetType ?? undefined} />
        ) : (
          <ExperimentKpis.CostSkeleton targetType={experiment.targetType ?? undefined} />
        ))}
      <ExperimentKpis.RunDuration experiment={experiment} />
      {supportsMetrics &&
        (settledUsage ? <ExperimentKpis.Tokens usage={settledUsage} /> : <ExperimentKpis.TokensSkeleton />)}
      <ExperimentKpis.AvgScore scoresByItemId={kpiScoresByItemId} />
    </ExperimentKpis>
  );
}

/** Whether the card a KPI label sits in is loading. */
const isBusy = (label: string) => screen.getByText(label).closest('[aria-busy="true"]') !== null;

describe('ExperimentKpis', () => {
  afterEach(cleanup);

  it('shows the overall average and wall-clock duration of a completed run', () => {
    render(<HostKpis experiment={completedExperiment} supportsMetrics={false} />);

    expect(screen.getByText('0.833')).toBeDefined();
    expect(screen.getByText('Run duration')).toBeDefined();
    expect(screen.getByText('5m')).toBeDefined();
  });

  describe('when the host has the usage and the metrics', () => {
    const renderWithMetrics = () =>
      render(<HostKpis experiment={completedExperiment} supportsMetrics usage={experimentTotalsUsage} />);

    it.each([
      ['shows the agent cost in fractional cents', '$0.012'],
      ['shows the total token count', '12,400'],
    ] as const)('%s', (_title, input) => {
      renderWithMetrics();
      expect(screen.getByText(input)).toBeDefined();
    });

    it('leads with cost, duration and tokens', () => {
      renderWithMetrics();
      const labels = screen.getAllByText(/^(Agent cost|Run duration|Total tokens|Avg score)$/);
      expect(labels.map(label => label.textContent)).toEqual([
        'Agent cost',
        'Run duration',
        'Total tokens',
        'Avg score',
      ]);
    });
  });

  describe('when the run is still in progress', () => {
    it('keeps the cost and token cards loading', () => {
      render(<HostKpis experiment={runningExperiment} supportsMetrics usage={experimentTotalsUsage} />);

      expect(isBusy('Agent cost')).toBe(true);
      expect(isBusy('Total tokens')).toBe(true);
      expect(screen.queryByText('$0.012')).toBeNull();
    });
  });

  describe('when the store cannot serve metrics', () => {
    const renderWithoutMetrics = () => render(<HostKpis experiment={completedExperiment} supportsMetrics={false} />);

    it('hides the cost and token cards', () => {
      renderWithoutMetrics();

      expect(screen.getByText('Avg score')).toBeDefined();
      expect(screen.queryByText('Agent cost')).toBeNull();
      expect(screen.queryByText('Total tokens')).toBeNull();
    });
  });

  describe('when the host is still loading the scores', () => {
    it('keeps the average score card loading', () => {
      render(
        <ExperimentKpis>
          <ExperimentKpis.AvgScoreSkeleton />
        </ExperimentKpis>,
      );

      expect(isBusy('Avg score')).toBe(true);
      expect(screen.queryByText('—')).toBeNull();
    });
  });
});
