import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  highlightSpans,
  selectScore,
  selectSpan,
  selectTrace,
  setSpanTab,
  setSpanView,
} from './traces-explorer-actions';
import type { TracesSelection } from './traces-explorer-actions';
import { TracesSelectionContext } from './traces-explorer-context';
import type { TracesSelectionActions } from './traces-explorer-context';
import type { TracesStateUpdates } from './use-traces-state-updates';

type TracesSelectionProviderProps = {
  selection: TracesSelection;
  updates: TracesStateUpdates;
  children: ReactNode;
};

/** The open trace, span, score and highlights, with the actions that change them. */
export function TracesSelectionProvider({ selection, updates, children }: TracesSelectionProviderProps) {
  const [actions] = useState<TracesSelectionActions>(() => {
    const update = (change: (current: TracesSelection) => TracesSelection) =>
      updates.updateSelection(change(updates.current().selection));
    return {
      selectTrace: traceId => update(current => selectTrace(current, traceId)),
      closeTrace: () => update(current => selectTrace(current, null)),
      selectSpan: spanId => update(current => selectSpan(current, spanId)),
      setSpanTab: tab => update(current => setSpanTab(current, tab)),
      setSpanView: view => update(current => setSpanView(current, view)),
      selectScore: scoreId => update(current => selectScore(current, scoreId)),
      highlightSpans: spanIds => update(current => highlightSpans(current, spanIds)),
    };
  });

  // Not memoized: the selection consumers (Layout, List, Panel) also re-render on filter and list
  // changes, which are what re-render the root while the selection stays the same.
  return (
    <TracesSelectionContext.Provider value={{ ...actions, selection, selectedTraceId: selection.traceId }}>
      {children}
    </TracesSelectionContext.Provider>
  );
}
