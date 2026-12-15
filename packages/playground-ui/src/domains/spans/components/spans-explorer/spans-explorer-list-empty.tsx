import { TracesListEmpty } from '../../../traces/components/traces-list/traces-list-empty';
import { useSpansExplorer } from './spans-explorer-context';

/** Says no span is listed, naming the filters when they narrow the list. */
export function SpansExplorerListEmpty() {
  const { filters } = useSpansExplorer();
  return (
    <TracesListEmpty message={filters.filtersApplied ? 'No spans found for applied filters' : 'No spans found yet'} />
  );
}
