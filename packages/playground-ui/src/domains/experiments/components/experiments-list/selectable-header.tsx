import type { ExperimentsListSelection } from './experiments-list-context';
import { useExperimentsList } from './experiments-list-context';
import { ExperimentsListHeaderCells } from './experiments-list-header-cells';
import { DataList } from '@/ds/components/DataList';

export function SelectableHeader({ selection }: { selection: ExperimentsListSelection }) {
  const { experiments } = useExperimentsList();
  const listedIds = experiments.map(experiment => experiment.id);

  return (
    <DataList.Top hasLeadingCell>
      <DataList.TopSelectCell
        checked={selectAllState(listedIds, selection.selectedExperimentIds)}
        onToggle={() => selection.onToggleAll(listedIds)}
        aria-label="Select all experiments"
      />
      <DataList.TopCells colStart={2}>
        <ExperimentsListHeaderCells />
      </DataList.TopCells>
    </DataList.Top>
  );
}

function selectAllState(listedIds: string[], selectedIds: string[]): boolean | 'indeterminate' {
  if (selectedIds.length === 0 || listedIds.length === 0) return false;
  return listedIds.every(id => selectedIds.includes(id)) ? true : 'indeterminate';
}
