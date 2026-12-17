// @vitest-environment jsdom
import type { DatasetExperimentResult } from '@mastra/client-js';
import { fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ExperimentResultsList, itemIdColumn } from '../experiment-results-list';
import type { ExperimentResultsListSelection } from '../experiment-results-list';
import { expectArrowNavigation, expectRovingTabindex, interactiveRows } from '@/test/keyboard';
import { renderWithProviders } from '@/test/render';

const makeResult = (id: string): DatasetExperimentResult => ({
  id,
  experimentId: 'exp-1',
  itemId: `item-${id}`,
  itemDatasetVersion: 1,
  input: 'input',
  output: 'output',
  groundTruth: null,
  error: null,
  startedAt: '2026-08-25T10:00:00.000Z',
  completedAt: '2026-08-25T10:00:01.000Z',
  retryCount: 0,
  traceId: null,
  status: null,
  tags: null,
  scores: [],
  createdAt: '2026-08-25T10:00:00.000Z',
});

const results = [makeResult('r-1'), makeResult('r-2'), makeResult('r-3')];

type ListOptions = { selection?: ExperimentResultsListSelection; onResultClick?: (result: { id: string }) => void };

const renderList = ({ selection, onResultClick = () => {} }: ListOptions = {}) =>
  renderWithProviders(
    <ExperimentResultsList results={results} columns={[itemIdColumn()]} selection={selection}>
      <ExperimentResultsList.Header />
      <ExperimentResultsList.Rows onResultClick={onResultClick} />
    </ExperimentResultsList>,
  );

describe('ExperimentResultsList keyboard navigation', () => {
  describe('when the list renders', () => {
    it('applies a roving tabindex across result rows', () => {
      renderList();
      const rows = interactiveRows();
      expect(rows).toHaveLength(3);
      expectRovingTabindex(rows);
    });
  });

  describe('when navigating with the keyboard', () => {
    it('moves focus with Arrow/Home/End keys', () => {
      renderList();
      expectArrowNavigation(interactiveRows());
    });
  });

  describe('when selection mode is active', () => {
    it('keeps keyboard navigation on the inner row buttons', () => {
      renderList({ selection: { selectedIds: new Set<string>(), onToggle: () => {} } });
      const rows = interactiveRows();
      expect(rows).toHaveLength(3);
      expectArrowNavigation(rows);
    });
  });

  describe('when activating a focused row', () => {
    it('reports the clicked row', () => {
      const onResultClick = vi.fn();
      renderList({ onResultClick });

      const [first, , third] = interactiveRows();
      if (!first || !third) throw new Error('Expected three result rows');
      fireEvent.focus(first);
      fireEvent.keyDown(first, { key: 'End' });
      fireEvent.click(third);

      expect(onResultClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'r-3' }));
    });
  });
});
