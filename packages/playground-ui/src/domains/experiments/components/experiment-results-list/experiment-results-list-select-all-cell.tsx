import { useExperimentResultsList } from './experiment-results-list-context';
import type { ExperimentResultsListSelection } from './experiment-results-list-types';
import { DataList } from '@/ds/components/DataList';

export function ExperimentResultsListSelectAllCell({ selection }: { selection: ExperimentResultsListSelection }) {
  const { results } = useExperimentResultsList();
  const { selectedIds, onToggleAll } = selection;
  if (!onToggleAll) return <DataList.TopCell>&nbsp;</DataList.TopCell>;
  const selectedCount = results.filter(result => selectedIds.has(result.id)).length;
  return (
    <DataList.TopSelectCell
      checked={selectAllState(selectedCount, results.length)}
      onToggle={onToggleAll}
      aria-label="Select all"
    />
  );
}

function selectAllState(selectedCount: number, total: number): boolean | 'indeterminate' {
  if (selectedCount === 0) return false;
  return selectedCount === total ? true : 'indeterminate';
}
