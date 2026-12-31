import { TracesListEmpty } from '../traces-list/traces-list-empty';
import { useTracesFilters } from './traces-explorer-context';

/** Says no trace is listed, naming the filters when they narrow the list. */
export function TracesExplorerListEmpty() {
  const { filtersApplied } = useTracesFilters();
  return <TracesListEmpty message={filtersApplied ? 'No traces found for applied filters' : 'No traces found yet'} />;
}
