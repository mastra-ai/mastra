// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { experiments, namelessExperiment } from '../../__tests__/fixtures/experiments';
import { ExperimentsList } from '../index';
import type { ExperimentsListSelection } from '../index';
import { expectArrowNavigation, expectRovingTabindex, interactiveRows } from '@/test/keyboard';
import { TestLinkProvider } from '@/test/link-provider';

const renderList = ({ selection }: { selection?: ExperimentsListSelection } = {}) =>
  render(
    <TestLinkProvider>
      <ExperimentsList experiments={experiments} selection={selection}>
        <ExperimentsList.Header />
        <ExperimentsList.Rows />
      </ExperimentsList>
    </TestLinkProvider>,
  );

describe('ExperimentsList keyboard navigation', () => {
  it('applies a roving tabindex to experiment rows', () => {
    renderList();

    const rows = interactiveRows();
    expect(rows.length).toBe(experiments.length);
    // The RowWrapper is the focus target; the link inside is out of the tab order.
    expect(rows.every(row => row.tagName === 'DIV')).toBe(true);
    expect(rows.every(row => row.querySelector('a')?.tabIndex === -1)).toBe(true);
    expectRovingTabindex(rows);
  });

  it('moves focus with ArrowDown/ArrowUp and jumps with Home/End', () => {
    renderList();

    expectArrowNavigation(interactiveRows());
  });

  describe('when rows are selectable', () => {
    const selection = (onToggleSelection = vi.fn()) => ({
      selectedExperimentIds: [],
      onToggleSelection,
      onToggleAll: vi.fn(),
    });

    it('keeps keyboard navigation and the experiment links on the row wrappers', () => {
      renderList({ selection: selection() });
      const rows = interactiveRows();
      expect(rows.length).toBe(experiments.length);
      expect(rows.every(row => row.tagName === 'DIV')).toBe(true);
      expect(rows.every(row => row.querySelector('a')?.tabIndex === -1)).toBe(true);
      expectArrowNavigation(rows);
    });

    it('toggles selection from the row checkbox only', () => {
      const onToggleSelection = vi.fn();
      renderList({ selection: selection(onToggleSelection) });

      const [, secondRow] = interactiveRows();
      if (!secondRow) throw new Error('Expected a second experiment row');
      fireEvent.click(secondRow);
      expect(onToggleSelection).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('checkbox', { name: `Select experiment ${namelessExperiment.id}` }));
      expect(onToggleSelection).toHaveBeenCalledWith(namelessExperiment.id);
    });
  });
});
