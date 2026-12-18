// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { ExperimentResultDetailState } from '../../hooks/use-experiment-result-detail-state';
import { ExperimentResultDetail } from '../experiment-result-detail';
import { ExperimentResultPanel } from '../experiment-result-panel';
import { agentTracedResult } from './fixtures/experiment-results';
import { tracedResultScores } from './fixtures/experiment-scores';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const TracePanelStub = ({ state }: { state: ExperimentResultDetailState }) =>
  state.featuredTraceId ? <aside aria-label="Trace">{state.featuredTraceId}</aside> : null;

/** The stack as a host composes it: the result panel with its trace button and scores. */
const renderDetail = ({ tracePanel }: { tracePanel?: (state: ExperimentResultDetailState) => ReactNode } = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentResultDetail scores={tracedResultScores} resultId={agentTracedResult.id} tracePanel={tracePanel}>
        {({ featuredScoreId, onScoreClick, showTrace }) => (
          <ExperimentResultPanel variant="inline" result={agentTracedResult} onClose={() => {}}>
            <ExperimentResultPanel.Header>
              <ExperimentResultPanel.Actions>
                {showTrace && <ExperimentResultPanel.TraceButton onClick={showTrace} />}
              </ExperimentResultPanel.Actions>
            </ExperimentResultPanel.Header>
            <ExperimentResultPanel.Content>
              <ExperimentResultPanel.Metrics>
                <ExperimentResultPanel.Scores
                  scores={tracedResultScores}
                  onScoreClick={onScoreClick}
                  featuredScoreId={featuredScoreId}
                />
              </ExperimentResultPanel.Metrics>
            </ExperimentResultPanel.Content>
          </ExperimentResultPanel>
        )}
      </ExperimentResultDetail>
    </TestLinkProvider>,
  );

describe('ExperimentResultDetail', () => {
  describe('when the host composes a result', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderDetail();

      expect(screen.getByRole('button', { name: 'Accuracy' })).toBeTruthy();
      expect(requests).toEqual([]);
    });
  });

  describe('when the host renders traces', () => {
    it('opens the result trace in the trace panel', () => {
      renderDetail({ tracePanel: state => <TracePanelStub state={state} /> });

      fireEvent.click(screen.getByRole('button', { name: 'See trace' }));

      expect(screen.getByRole('complementary', { name: 'Trace' }).textContent).toBe('trace-res-agent-traced');
    });
  });

  describe('when the host renders no traces', () => {
    it('offers no trace link', () => {
      renderDetail();

      expect(screen.queryByRole('button', { name: 'See trace' })).toBeNull();
    });
  });

  describe('when a score is clicked', () => {
    it('opens that score next to the result', async () => {
      renderDetail();

      fireEvent.click(screen.getByRole('button', { name: 'Accuracy' }));

      expect(await screen.findByRole('dialog', { name: 'Score accuracy' })).toBeTruthy();
    });
  });
});
