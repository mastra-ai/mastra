import { useExperimentsList } from './experiments-list-context';
import { ExperimentsListHeaderCells } from './experiments-list-header-cells';
import { SelectableHeader } from './selectable-header';
import { DataList } from '@/ds/components/DataList';

/** The column headers, with a select-all checkbox when the list is selectable. Status and Date sort the list when the host passes `onSortChange`. */
export function ExperimentsListHeader() {
  const { selection } = useExperimentsList();
  if (selection) return <SelectableHeader selection={selection} />;
  return (
    <DataList.Top>
      <ExperimentsListHeaderCells />
    </DataList.Top>
  );
}
