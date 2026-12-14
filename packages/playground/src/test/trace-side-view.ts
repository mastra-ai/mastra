import { fireEvent, waitFor, within } from '@testing-library/react';

/** The trace panel's side column (Messages / Feedback / Scores). */
export const traceSideColumn = (container?: HTMLElement) => {
  const root = container ?? document.body;
  const column = root.querySelector('[data-trace-side-column]');
  if (!column) throw new Error('trace side column not found');
  return column as HTMLElement;
};

/**
 * A tab of the trace panel's side column. The host holds the column with its skeleton until the trace
 * spans land, then swaps in the tabs, so the column is looked up again on every try.
 */
export const findTraceSideTab = (name: RegExp, container?: HTMLElement) =>
  waitFor(() => within(traceSideColumn(container)).getByRole('tab', { name }));

/** Picks a view (Messages / Feedback / Scores) in the trace panel's side column tabs. */
export const pickTraceSideView = async (name: RegExp, container?: HTMLElement) => {
  fireEvent.click(await findTraceSideTab(name, container));
};

/** Accessible name of the currently selected side column view. */
export const traceSideViewLabel = (container?: HTMLElement) =>
  within(traceSideColumn(container))
    .getAllByRole('tab')
    .find(tab => tab.getAttribute('aria-selected') === 'true')?.textContent ?? '';
