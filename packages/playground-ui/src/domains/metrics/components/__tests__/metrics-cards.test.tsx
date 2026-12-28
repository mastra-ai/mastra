// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MetricsProvider } from '../../hooks/use-metrics';
import { AgentRuns } from './fixtures/hosts/agent-runs';
import { FailureRate } from './fixtures/hosts/failure-rate';
import { Latency } from './fixtures/hosts/latency';
import { Scores } from './fixtures/hosts/scores';
import { TokenUsage } from './fixtures/hosts/token-usage';
import { TraceVolume } from './fixtures/hosts/trace-volume';
import { Usage } from './fixtures/hosts/usage';
import { emptyMetrics, failingMetrics, pickView, seedMetrics } from './metrics-msw';
import { renderWithProviders } from '@/test/render';

const onEntityClick = vi.fn();
const onThreadClick = vi.fn();

function renderDashboard() {
  onEntityClick.mockReset();
  onThreadClick.mockReset();
  return renderWithProviders(
    <MetricsProvider preset="24h" filterTokens={[]} onPresetChange={() => {}} onFilterTokensChange={() => {}}>
      <TokenUsage />
      <AgentRuns />
      <FailureRate />
      <Latency />
      <TraceVolume onEntityClick={onEntityClick} />
      <Usage onThreadClick={onThreadClick} />
      <Scores />
    </MetricsProvider>,
  );
}

describe('Metrics cards', () => {
  describe('when the range has data', () => {
    beforeEach(() => {
      seedMetrics();
      renderDashboard();
    });

    it('says when a latency view has no runs', async () => {
      expect(await screen.findByText('4.50s')).toBeDefined();
      await pickView('Agent latency', 'Workflow latency');
      expect(await screen.findByText('No data in this range')).toBeDefined();
    });

    it('ranks threads by what they spent and reports which one was clicked', async () => {
      await screen.findByRole('button', { name: /Chef Agent/ });
      await pickView('Usage by agent', 'Usage by thread');
      fireEvent.click(await screen.findByRole('button', { name: /thread-big/ }));
      expect(onThreadClick).toHaveBeenCalledWith('thread-big');
      expect(screen.getByText('$1.25')).toBeDefined();
      expect(screen.getByText('42.0K')).toBeDefined();
    });

    it('charts each scorer found in the recent scores', async () => {
      expect(await screen.findByText('Answer relevancy')).toBeDefined();
    });
  });

  describe('when the range is empty', () => {
    it('says so in every card', async () => {
      emptyMetrics();
      renderDashboard();

      // Every chart says the same: token usage, runs, failure rate, latency and scores. Tables say what's missing.
      await waitFor(() => expect(screen.getAllByText('No data in this range')).toHaveLength(5));
      expect(screen.getByText('No runs in this range.')).toBeDefined();
      expect(screen.getByText('No model usage in this range.')).toBeDefined();
    });
  });

  describe('when the metrics API fails', () => {
    beforeEach(() => {
      failingMetrics();
      renderDashboard();
    });

    it('shows an error in every chart card instead of an empty state', async () => {
      // Token usage, runs, failure rate, latency, trace volume, usage and scores (after the client's retries).
      await waitFor(
        () => expect(screen.getAllByText("Couldn't load this data. Try again in a moment.")).toHaveLength(7),
        { timeout: 5000 },
      );
      expect(screen.queryByText('No data in this range')).toBeNull();
    });
  });
});
