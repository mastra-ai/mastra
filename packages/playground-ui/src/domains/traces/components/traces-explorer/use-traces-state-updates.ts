import { useRef, useState } from 'react';
import { clearSelection, isSelectionEmpty } from './traces-explorer-actions';
import type { TracesExplorerState, TracesFilters, TracesSelection } from './traces-explorer-actions';

export type TracesStateUpdates = {
  /** The host's latest selection and filters, including a change emitted earlier in the same tick. */
  current: () => TracesExplorerState;
  updateSelection: (next: TracesSelection) => void;
  /** A filter change clears the selection: the selected row may no longer be listed. */
  updateFilters: (next: TracesFilters) => void;
};

/**
 * Stable updates of the host's explorer state. They read the latest props when they run, so the host
 * doesn't need stable callbacks, and a second action in the same tick (the date picker fires a preset then
 * its dates) builds on the first instead of the stale props.
 */
export function useTracesStateUpdates(
  selection: TracesSelection,
  filters: TracesFilters,
  onChange: (next: TracesExplorerState) => void,
): TracesStateUpdates {
  const latest = useRef({ selection, filters, onChange });
  latest.current = { selection, filters, onChange };

  const [updates] = useState<TracesStateUpdates>(() => {
    const emit = (next: TracesExplorerState) => {
      latest.current.selection = next.selection;
      latest.current.filters = next.filters;
      latest.current.onChange(next);
    };
    return {
      current: () => ({ selection: latest.current.selection, filters: latest.current.filters }),
      updateSelection: next => {
        if (next === latest.current.selection) return;
        emit({ selection: next, filters: latest.current.filters });
      },
      updateFilters: next => {
        const { selection: currentSelection, filters: currentFilters } = latest.current;
        if (next === currentFilters) return;
        emit({
          filters: next,
          selection: isSelectionEmpty(currentSelection) ? currentSelection : clearSelection(currentSelection),
        });
      },
    };
  });
  return updates;
}
