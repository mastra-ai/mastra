// @vitest-environment jsdom
import type { DatasetExperimentResult } from '@mastra/client-js';
import { fireEvent, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  ExperimentResultsList,
  costColumn,
  durationColumn,
  inputColumn,
  itemIdColumn,
  outputAndErrorColumns,
  scorerColumns,
  tagsColumn,
  tokensColumn,
} from '../experiment-results-list';

import type { ExperimentResultsListColumn, ExperimentResultsListSelection } from '../experiment-results-list';
import { tracedItemUsage } from './fixtures/experiment-item-usage';
import {
  agentFailedResult,
  agentMarkdownResult,
  agentTracedResult,
  workflowResult,
} from './fixtures/experiment-results';
import { LoadingMore } from '@/ds/components/LoadingMore';
import { expectComputedTag } from '@/test/computed-tag';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const makeResult = (id: string, error: DatasetExperimentResult['error'] = null): DatasetExperimentResult => ({
  id,
  experimentId: 'exp-1',
  itemId: `item-${id}`,
  itemDatasetVersion: 1,
  input: 'input',
  output: 'output',
  groundTruth: null,
  error,
  startedAt: '2026-08-25T10:00:00.000Z',
  completedAt: '2026-08-25T10:00:01.000Z',
  retryCount: 0,
  traceId: null,
  status: null,
  tags: null,
  scores: [],
  createdAt: '2026-08-25T10:00:00.000Z',
});

/** The list as a host composes it. */
const renderList = ({
  results,
  columns = [itemIdColumn()],
  selection,
  onResultClick = vi.fn(),
  featuredResultId,
  footer,
}: {
  results: DatasetExperimentResult[];
  columns?: ExperimentResultsListColumn[];
  selection?: ExperimentResultsListSelection;
  onResultClick?: (result: { id: string }) => void;
  featuredResultId?: string;
  footer?: ReactNode;
}) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentResultsList results={results} columns={columns} selection={selection}>
        <ExperimentResultsList.Header />
        {results.length === 0 ? (
          <ExperimentResultsList.Empty />
        ) : (
          <ExperimentResultsList.Rows onResultClick={onResultClick} featuredResultId={featuredResultId} />
        )}
        {footer}
      </ExperimentResultsList>
    </TestLinkProvider>,
  );

describe('ExperimentResultsList', () => {
  describe('when it lists the results the host loaded', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderList({ results: [makeResult('r-1')] });

      expect(screen.getByText('item-r-1')).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('reports the clicked result', () => {
      const onResultClick = vi.fn();
      renderList({ results: [makeResult('r-1')], onResultClick, columns: [itemIdColumn(), durationColumn()] });

      fireEvent.click(screen.getByTestId('result-duration-r-1'));

      expect(onResultClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'r-1' }));
    });
  });

  describe('for a result without an error', () => {
    it('keeps the default row tone', () => {
      const { container } = renderList({ results: [makeResult('r-1')] });

      expect(container.querySelector('[data-variant="error"]')).toBeNull();
    });
  });

  describe('for a result with an error', () => {
    it('tints the row with the error tone', () => {
      const { container } = renderList({ results: [makeResult('r-1', { message: 'boom' })] });

      expect(container.querySelector('[data-variant="error"]')).not.toBeNull();
    });
  });

  describe('when the host lists nothing', () => {
    it('says there is no result yet', () => {
      renderList({ results: [] });

      expect(screen.getByText('No results yet')).toBeTruthy();
    });
  });

  describe('with the tags column', () => {
    it('renders each tag with colors computed from its value', () => {
      renderList({ results: [{ ...makeResult('r-1'), tags: ['alpha', 'beta'] }], columns: [tagsColumn()] });

      expectComputedTag(screen.getByText('alpha'), 'alpha');
      expectComputedTag(screen.getByText('beta'), 'beta');
    });

    it('renders an empty tags cell when the result has no tags', () => {
      renderList({ results: [makeResult('r-1')], columns: [tagsColumn()] });

      expect(screen.getByText('Tags')).toBeTruthy();
      expect(screen.getByTestId('result-tags-r-1').textContent).toBe('');
    });
  });

  describe('with the output and error columns the results call for', () => {
    it('adds Output when a result has output to preview, and Error when one failed', () => {
      const results = [agentMarkdownResult, agentFailedResult];

      renderList({ results, columns: [itemIdColumn(), ...outputAndErrorColumns(results)] });

      expect(screen.getByText('Output')).toBeTruthy();
      expect(screen.getByText('Error')).toBeTruthy();
    });

    it('adds neither when no result has output text or an error', () => {
      expect(outputAndErrorColumns([workflowResult]).map(column => column.key)).toEqual([]);
    });

    it('renders the raw agent text without rendering markdown', () => {
      renderList({ results: [agentMarkdownResult], columns: outputAndErrorColumns([agentMarkdownResult]) });

      expect(screen.getByTestId('result-output-res-agent-ok').textContent).toBe('# Title\n\n**bold**');
      expect(screen.queryByRole('heading', { name: 'Title' })).toBeNull();
    });

    it('renders the error message', () => {
      renderList({ results: [agentFailedResult], columns: outputAndErrorColumns([agentFailedResult]) });

      expect(screen.getByTestId('result-error-res-agent-fail').textContent).toBe('model exploded');
    });
  });

  describe('with the duration column', () => {
    it('shows how long the item took', () => {
      renderList({ results: [makeResult('r-1')], columns: [durationColumn()] });

      expect(screen.getByTestId('result-duration-r-1').textContent).toBe('1s');
    });
  });

  describe('with the cost and tokens columns', () => {
    const usageColumns = [
      costColumn(result => (
        <ExperimentResultsList.CostCell resultId={result.id} usage={result.traceId ? tracedItemUsage : undefined} />
      )),
      tokensColumn(result => (
        <ExperimentResultsList.TokensCell resultId={result.id} usage={result.traceId ? tracedItemUsage : undefined} />
      )),
    ];

    it('shows the cost and the input plus output tokens of each traced item', () => {
      renderList({ results: [agentTracedResult], columns: usageColumns });

      expect(screen.getByTestId('result-cost-res-agent-traced').textContent).toBe('$0.002');
      expect(screen.getByTestId('result-tokens-res-agent-traced').textContent).toBe('1,500');
    });

    it('leaves usage empty for items without a trace', () => {
      renderList({ results: [workflowResult], columns: usageColumns });

      expect(screen.getByTestId('result-cost-res-workflow').textContent).toBe('-');
      expect(screen.getByTestId('result-tokens-res-workflow').textContent).toBe('-');
    });

    it('marks the usage as loading while the host loads it', () => {
      renderList({
        results: [agentTracedResult],
        columns: [
          costColumn(() => <ExperimentResultsList.UsageCellSkeleton />),
          tokensColumn(() => <ExperimentResultsList.UsageCellSkeleton />),
        ],
      });

      expect(screen.getAllByRole('status', { name: 'Loading usage' })).toHaveLength(2);
    });
  });

  describe('with scorer columns', () => {
    const withReason = { 'item-r-1': [{ scorerId: 'answer-relevancy', score: 0.5, reason: 'Because **bold**' }] };

    it('adds one column per scorer, linked to the scorer page in the same tab', () => {
      renderList({ results: [makeResult('r-1')], columns: scorerColumns(withReason) });

      const link = screen.getByText('answer-relevancy').closest('a');
      expect(link?.getAttribute('href')).toBe('/scorers/answer-relevancy');
      expect(link?.hasAttribute('target')).toBe(false);
    });

    it('renders the reason as markdown when the info icon is hovered', async () => {
      renderList({ results: [makeResult('r-1')], columns: scorerColumns(withReason) });

      fireEvent.mouseEnter(screen.getByTestId('score-reason-answer-relevancy'));

      expect((await screen.findByText('bold')).tagName).toBe('STRONG');
    });

    it('does not open the result when the reason card is clicked', async () => {
      const onResultClick = vi.fn();
      renderList({ results: [makeResult('r-1')], columns: scorerColumns(withReason), onResultClick });

      fireEvent.mouseEnter(screen.getByTestId('score-reason-answer-relevancy'));
      fireEvent.click(await screen.findByText('bold'));

      expect(onResultClick).not.toHaveBeenCalled();
    });

    it('does not nest a button inside the row button', () => {
      const { container } = renderList({ results: [makeResult('r-1')], columns: scorerColumns(withReason) });

      expect(container.querySelector('button button')).toBeNull();
    });

    it('renders only the score value when the scorer gave no reason', () => {
      renderList({
        results: [makeResult('r-1')],
        columns: scorerColumns({ 'item-r-1': [{ scorerId: 'answer-relevancy', score: 0.5, reason: null }] }),
      });

      expect(screen.getByText('0.500')).toBeTruthy();
      expect(screen.queryByTestId('score-reason-answer-relevancy')).toBeNull();
    });
  });

  describe('when the rows are selectable', () => {
    it('toggles a result from its checkbox and every result from the header', () => {
      const selection = { selectedIds: new Set<string>(), onToggle: vi.fn(), onToggleAll: vi.fn() };
      renderList({
        results: [makeResult('r-1'), makeResult('r-2')],
        columns: [itemIdColumn(), inputColumn()],
        selection,
      });

      fireEvent.click(screen.getByLabelText('Select result item-r-2'));
      fireEvent.click(screen.getByLabelText('Select all'));

      expect(selection.onToggle).toHaveBeenCalledWith('r-2');
      expect(selection.onToggleAll).toHaveBeenCalledOnce();
    });
  });

  describe('when the host loads the first page', () => {
    it('announces the results as loading', () => {
      renderWithProviders(<ExperimentResultsList.Skeleton columns={[itemIdColumn(), inputColumn()]} />);

      expect(screen.getByRole('status', { name: 'Loading results' })).toBeTruthy();
    });
  });

  describe('when the host loads the next page', () => {
    it('announces more results as loading under the rows', () => {
      renderList({ results: [makeResult('r-1')], footer: <LoadingMore loading label="Loading more results" /> });

      expect(screen.getByRole('status', { name: 'Loading more results' })).toBeTruthy();
    });
  });
});
