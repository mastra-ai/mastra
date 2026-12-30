// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { WorkflowsListProps } from '../workflows-list';
import { WorkflowsList } from '../workflows-list';
import { originWorkflowsFixture, runCountsFixture, workflowsFixture } from './fixtures/workflows';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';

/** The list as a host composes it: the header, the rows, and the line that says nothing matched. */
function ComposedList(props: Omit<WorkflowsListProps, 'children'>) {
  return (
    <TestLinkProvider>
      <WorkflowsList {...props}>
        <WorkflowsList.Header />
        <WorkflowsList.Rows />
        <WorkflowsList.NoMatch />
      </WorkflowsList>
    </TestLinkProvider>
  );
}

const renderList = (props: Partial<Omit<WorkflowsListProps, 'children'>> = {}) =>
  render(<ComposedList workflows={workflowsFixture} runCounts={runCountsFixture} {...props} />);

/** Full row scope (toggle cell + link) — the wrapper carrying the row marker. */
const rowFor = (name: string) => {
  const row = screen.getByText(name).closest<HTMLElement>('.data-list-row');
  if (!row) throw new Error(`No row found for ${name}`);
  return within(row);
};

const interactiveRows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-row-index]'));

/** The registry keys of the root rows, top to bottom. */
const rootKeys = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-row-index] > a')).map(link =>
    link.getAttribute('href')?.replace('/workflows/', ''),
  );

describe('WorkflowsList', () => {
  describe('when the list renders', () => {
    it('shows the workflow rows and the count columns without a request of its own', () => {
      const requests = recordRequests();
      renderList();

      expect(screen.getByText('prd-ship-product')).not.toBeNull();
      expect(screen.getByText('Running')).not.toBeNull();
      expect(screen.getByText('Pending input')).not.toBeNull();
      expect(screen.getByText('Number of steps')).not.toBeNull();
      expect(requests).toEqual([]);
    });

    it('keeps the expand toggle outside the row link', () => {
      renderList();

      const toggle = screen.getByRole('button', { name: 'Expand nested workflows of prd-ship-product' });
      expect(toggle.closest('a')).toBeNull();
    });
  });

  describe('when workflows have registered nested children', () => {
    it('shows a nested badge listing children resolved across registry key styles', () => {
      renderList();

      const badge = rowFor('prd-ship-product').getByTitle('Nested workflows: prd-groom-product, prd-fix-product');
      expect(badge.textContent?.trim()).toBe('2');
    });

    it('offers no badge or toggle on plain leaf rows', () => {
      renderList();

      const leafRow = rowFor('prd-fix-product');
      expect(leafRow.queryByTitle(/Nested workflows/)).toBeNull();
      expect(leafRow.queryByRole('button')).toBeNull();
    });
  });

  describe('when a parent row is expanded', () => {
    it('reveals child rows linked by registry key and collapses back', () => {
      renderList();

      expect(screen.getAllByText('prd-groom-product')).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Expand nested workflows of prd-ship-product' }));

      // Root row + child row: both render the name inside a link to the
      // registry-keyed page, and both carry the child's own nested badge.
      const anchors = screen
        .getAllByText('prd-groom-product')
        .map(el => el.closest('a'))
        .filter((anchor): anchor is HTMLAnchorElement => anchor !== null);
      expect(anchors).toHaveLength(2);
      for (const anchor of anchors) {
        expect(anchor.getAttribute('href')).toBe('/workflows/prdGroomProduct');
        expect(within(anchor).getByTitle(/Nested workflows: use-case-arch/)).not.toBeNull();
      }

      fireEvent.click(screen.getByRole('button', { name: 'Collapse nested workflows of prd-ship-product' }));
      expect(screen.getAllByText('prd-groom-product')).toHaveLength(1);
    });

    it('expands a child row from its own toggle', () => {
      renderList();

      fireEvent.click(screen.getByRole('button', { name: 'Expand nested workflows of prd-ship-product' }));
      expect(screen.queryByText('use-case-arch')).toBeNull();

      // Two toggles named for prd-groom-product now exist; DOM order puts the
      // child row (inside prd-ship-product's subtree) first, the root row after.
      const groomToggles = screen.getAllByRole('button', { name: 'Expand nested workflows of prd-groom-product' });
      expect(groomToggles).toHaveLength(2);
      fireEvent.click(groomToggles[0]);
      expect(screen.getByText('use-case-arch')).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Collapse nested workflows of prd-groom-product' }));
      expect(screen.queryByText('use-case-arch')).toBeNull();
    });
  });

  describe('when nested workflows are not registered standalone', () => {
    it('renders them as non-link rows marked not registered', () => {
      renderList();

      expect(screen.queryByText('use-case-arch')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Expand nested workflows of prd-groom-product' }));

      const unregisteredName = screen.getByText('use-case-arch');
      expect(unregisteredName.closest('a')).toBeNull();
      expect(unregisteredName.closest('.data-list-row')).not.toBeNull();
      expect(screen.getByText('not registered')).not.toBeNull();
    });
  });

  describe('when workflows nest each other in a cycle', () => {
    it('does not offer expansion into an ancestor', () => {
      renderList();

      expect(screen.getAllByRole('button', { name: /nested workflows of loop-b/ })).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: 'Expand nested workflows of loop-a' }));

      // loop-b renders twice (root + child), but the child row must not offer
      // expanding back into loop-a — the toggle count for loop-b stays 1.
      expect(screen.getAllByText('loop-b')).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: /nested workflows of loop-b/ })).toHaveLength(1);
    });
  });

  describe('when runs are active or suspended', () => {
    it('shows the running and pending-input counts the host gives, and hides zeros', () => {
      renderList();

      expect(rowFor('eng-runner').getByLabelText('3 runs in progress')).not.toBeNull();
      // HITL: suspended runs surface in the Pending input column.
      expect(rowFor('prd-groom-product').getByLabelText('2 runs awaiting input')).not.toBeNull();
      // Idle workflows render empty count cells, never a zero.
      expect(rowFor('prd-fix-product').queryByText('0')).toBeNull();
    });

    it('leaves the count columns blank when the host has no counts', () => {
      renderList({ runCounts: undefined });

      expect(screen.getByText('eng-runner')).not.toBeNull();
      expect(screen.queryByLabelText(/runs? in progress/)).toBeNull();
      expect(screen.queryByLabelText(/awaiting input/)).toBeNull();
    });
  });

  describe('when searching', () => {
    it('filters rows by the search term', () => {
      renderList({ search: 'Single entry' });

      expect(screen.getByText('prd-ship-product')).not.toBeNull();
      expect(screen.queryByText('eng-runner')).toBeNull();
      expect(screen.queryByText('loop-a')).toBeNull();
      expect(screen.queryByText('No Workflows match your search')).toBeNull();
    });

    it('shows the no-match message when nothing matches', () => {
      renderList({ search: 'zzz-no-such-workflow' });

      expect(screen.getByText('No Workflows match your search')).not.toBeNull();
    });
  });

  describe('when navigating with the keyboard', () => {
    it('applies a roving tabindex to workflow link rows only', () => {
      renderList();

      const rowElements = interactiveRows();
      expect(rowElements.length).toBeGreaterThan(1);
      // The RowWrapper is the focus target; the link inside is out of the tab order.
      expect(rowElements.every(row => row.tagName === 'DIV')).toBe(true);
      expect(rowElements.every(row => row.querySelector('a')?.tabIndex === -1)).toBe(true);
      expect(rowElements.map(row => row.tabIndex)).toEqual([0, ...rowElements.slice(1).map(() => -1)]);
    });

    it('moves focus between rows with ArrowDown/ArrowUp and jumps with Home/End', () => {
      renderList();

      const rowElements = interactiveRows();
      fireEvent.focus(rowElements[0]);
      fireEvent.keyDown(rowElements[0], { key: 'ArrowDown' });
      expect(document.activeElement).toBe(rowElements[1]);

      fireEvent.keyDown(rowElements[1], { key: 'End' });
      expect(document.activeElement).toBe(rowElements[rowElements.length - 1]);

      fireEvent.keyDown(rowElements[rowElements.length - 1], { key: 'Home' });
      expect(document.activeElement).toBe(rowElements[0]);
    });

    it('skips unregistered non-link rows when expanded children are not registered', () => {
      renderList();

      fireEvent.click(screen.getByRole('button', { name: 'Expand nested workflows of prd-groom-product' }));
      const unregisteredRow = screen.getByText('use-case-arch').closest<HTMLElement>('.data-list-row');

      expect(unregisteredRow?.querySelector('[data-row-index]')).toBeNull();

      const indices = interactiveRows().map(row => Number(row.dataset.rowIndex));
      expect(indices).toEqual(indices.map((_, i) => i));
    });
  });

  describe('when sorted from the Name column', () => {
    it('orders root workflows A to Z, then asks for Z to A when the header is toggled', () => {
      const onSortChange = vi.fn<NonNullable<WorkflowsListProps['onSortChange']>>();
      const { rerender } = renderList({ onSortChange });

      fireEvent.click(screen.getByRole('button', { name: 'Name, not sorted, sort ascending' }));
      expect(onSortChange).toHaveBeenCalledWith('asc', 'name');

      rerender(
        <ComposedList
          workflows={workflowsFixture}
          runCounts={runCountsFixture}
          sort={{ key: 'name', direction: 'asc' }}
          onSortChange={onSortChange}
        />,
      );
      expect(rootKeys()).toEqual(['engRunner', 'loopA', 'loopB', 'prdFixProduct', 'prdGroomProduct', 'prdShipProduct']);

      fireEvent.click(screen.getByRole('button', { name: 'Name, sorted ascending, sort descending' }));
      expect(onSortChange).toHaveBeenLastCalledWith('desc', 'name');
    });

    it('shows plain headers when the host does not sort', () => {
      renderList();

      expect(screen.queryByRole('button', { name: /^Name/ })).toBeNull();
      expect(screen.getByText('Name')).not.toBeNull();
    });
  });

  describe('when sorted from the Running column', () => {
    it('puts the workflow with the most running runs first when descending', () => {
      renderList({ sort: { key: 'running', direction: 'desc' }, onSortChange: () => {} });

      expect(interactiveRows()[0]?.textContent).toContain('eng-runner');
    });
  });

  describe('when workflows carry an origin field', () => {
    it("shows the Dynamic badge only for origin: 'dynamic'", () => {
      renderList({ workflows: originWorkflowsFixture });

      expect(screen.getByText('code-wf')).not.toBeNull();
      expect(screen.getByText('dynamic-wf')).not.toBeNull();
      expect(screen.getByText('legacy-wf')).not.toBeNull();

      expect(screen.getAllByText('Dynamic')).toHaveLength(1);
      expect(rowFor('dynamic-wf').getByText('Dynamic')).not.toBeNull();
      expect(rowFor('code-wf').queryByText('Dynamic')).toBeNull();
      expect(rowFor('legacy-wf').queryByText('Dynamic')).toBeNull();
    });
  });
});

describe('WorkflowsList.Skeleton', () => {
  it('stands in for the list while the host loads the workflows', () => {
    render(<WorkflowsList.Skeleton />);

    expect(screen.getByRole('status', { name: 'Loading workflows' })).not.toBeNull();
  });
});
