// @vitest-environment jsdom
import { fireEvent, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildComparisonRows } from '../build-comparison-rows';
import { ExperimentsComparison } from '../experiments-comparison';
import type { ExperimentsComparisonProps, ExperimentsComparisonTitlesProps } from '../experiments-comparison';
import {
  BASELINE_ID,
  CONTENDER_ID,
  baselineResults,
  baselineUsage,
  comparisonResponse,
  contenderResults,
  contenderUsage,
} from './fixtures/comparison';
import { comparedExperimentsById } from './fixtures/experiments';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';

const experimentIds = [BASELINE_ID, CONTENDER_ID];
const usageById = { [BASELINE_ID]: baselineUsage, [CONTENDER_ID]: contenderUsage };
const rows = buildComparisonRows({
  comparison: comparisonResponse,
  experimentIds,
  resultsById: { [BASELINE_ID]: baselineResults, [CONTENDER_ID]: contenderResults },
  usageById,
});

const loadedParts = (
  <>
    <ExperimentsComparison.Titles />
    <ExperimentsComparison.Summary />
    <ExperimentsComparison.Rows
      side={(column, controls) => <ExperimentsComparison.SideCell column={column} {...controls} />}
    />
  </>
);

const renderComparison = ({
  root,
  children = loadedParts,
}: {
  root?: Partial<Omit<ExperimentsComparisonProps, 'children'>>;
  children?: ReactNode;
} = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <ExperimentsComparison
        experimentIds={experimentIds}
        experimentsById={comparedExperimentsById}
        rows={rows}
        {...root}
      >
        {children}
      </ExperimentsComparison>
    </TestLinkProvider>,
  );

const itemRow = (itemId: string) => screen.getByRole('row', { name: itemId });
const summaryOf = (side: string) =>
  within(screen.getByRole('row', { name: 'Summary' })).getByRole('cell', { name: side });

describe('ExperimentsComparison', () => {
  describe('when the host has loaded the comparison', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderComparison();

      expect(itemRow('item-a')).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('renders a row per compared item', () => {
      renderComparison();

      expect(itemRow('item-a')).toBeTruthy();
      expect(itemRow('item-b')).toBeTruthy();
      expect(itemRow('item-c')).toBeTruthy();
    });

    it('titles every column with its experiment', () => {
      renderComparison();

      expect(screen.getByRole('columnheader', { name: 'Baseline' })).toBeTruthy();
      expect(screen.getByRole('columnheader', { name: 'Contender 1' })).toBeTruthy();
    });
  });

  describe('when the store serves usage', () => {
    it('shows the total cost of each experiment in the summary', () => {
      renderComparison({
        children: (
          <>
            <ExperimentsComparison.Titles />
            <ExperimentsComparison.Summary showUsage usageById={usageById} />
          </>
        ),
      });

      expect(within(summaryOf('Baseline')).getByText('Total cost')).toBeTruthy();
    });
  });

  describe('when the host still loads the results', () => {
    it('keeps the item rows and marks every side and summary as loading', () => {
      renderComparison({
        children: (
          <>
            <ExperimentsComparison.Titles />
            <ExperimentsComparison.SummarySkeleton />
            <ExperimentsComparison.Rows side={() => <ExperimentsComparison.SideCellSkeleton />} />
          </>
        ),
      });

      expect(within(itemRow('item-a')).getByRole('cell', { name: 'Baseline' })).toBeTruthy();
      expect(
        within(within(itemRow('item-a')).getByRole('cell', { name: 'Baseline' })).getByRole('status', {
          name: 'Loading result',
        }),
      ).toBeTruthy();
      expect(within(summaryOf('Contender 1')).getByRole('status', { name: 'Loading summary' })).toBeTruthy();
    });
  });

  describe('when the host renders an item panel', () => {
    it('opens the clicked row in the item panel', () => {
      renderComparison({ root: { itemPanel: ({ itemId }) => <aside aria-label="Item panel">{itemId}</aside> } });

      fireEvent.click(itemRow('item-b'));

      expect(screen.getByRole('complementary', { name: 'Item panel' }).textContent).toBe('item-b');
    });
  });

  describe('when the host renders no item panel', () => {
    it('keeps the rows out of the tab order', () => {
      renderComparison();

      expect(itemRow('item-a').getAttribute('tabindex')).toBeNull();
    });
  });

  describe('when the host renders a trace panel', () => {
    it('opens the cell trace in the trace panel', () => {
      renderComparison({ root: { tracePanel: ({ traceId }) => <aside aria-label="Trace panel">{traceId}</aside> } });

      const baselineCell = within(itemRow('item-a')).getByRole('cell', { name: 'Baseline' });
      fireEvent.click(within(baselineCell).getByRole('button', { name: 'View trace' }));

      expect(screen.getByRole('complementary', { name: 'Trace panel' }).textContent).toBe('trace-res-baseline-a');
    });
  });

  describe('when the host renders no trace panel', () => {
    it('offers no trace link', () => {
      renderComparison();

      expect(screen.queryByRole('button', { name: 'View trace' })).toBeNull();
    });
  });

  describe('when the host can rename experiments', () => {
    it('renames the experiment of the column', async () => {
      const onRenameExperiment = vi.fn<NonNullable<ExperimentsComparisonTitlesProps['onRenameExperiment']>>(
        async () => {},
      );
      renderComparison({ children: <ExperimentsComparison.Titles onRenameExperiment={onRenameExperiment} /> });

      const contenderHeader = screen.getByRole('columnheader', { name: 'Contender 1' });
      fireEvent.click(within(contenderHeader).getByRole('button', { name: 'Contender run' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename experiment' }));
      fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: 'Renamed contender' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));

      await vi.waitFor(() =>
        expect(onRenameExperiment).toHaveBeenCalledWith(comparedExperimentsById[CONTENDER_ID], {
          name: 'Renamed contender',
          description: 'Entity extraction evaluation using Model A',
        }),
      );
    });
  });
});

describe('ExperimentsComparison states the host renders', () => {
  describe('when the comparison loads', () => {
    it('shows a loading status', () => {
      renderWithProviders(<ExperimentsComparison.Skeleton experimentIds={['baseline', 'contender']} />);

      expect(screen.getByRole('status', { name: 'Loading comparison' })).toBeTruthy();
      expect(screen.getAllByRole('columnheader')).toHaveLength(3);
    });
  });

  describe('when the comparison failed to load', () => {
    it('explains the error', () => {
      renderWithProviders(<ExperimentsComparison.Error error={new Error('Comparison unavailable')} />);

      expect(screen.getByText('Comparison unavailable')).toBeTruthy();
    });
  });

  describe('when there is nothing to compare', () => {
    it('says so', () => {
      renderWithProviders(<ExperimentsComparison.Empty />);

      expect(screen.getByText('No comparison data')).toBeTruthy();
    });
  });
});
