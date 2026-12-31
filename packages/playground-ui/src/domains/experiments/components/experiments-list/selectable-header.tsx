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

/** Picks outside the listed experiments, e.g. after a filter, don't count. */
function selectAllState(listedIds: string[], selectedIds: string[]): boolean | 'indeterminate' {
  const selected = new Set(selectedIds);
  const listedSelected = listedIds.filter(id => selected.has(id)).length;
  if (listedSelected === 0) return false;
  return listedSelected === listedIds.length ? true : 'indeterminate';
}
