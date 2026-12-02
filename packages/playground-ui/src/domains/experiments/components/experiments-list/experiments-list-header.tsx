import type { ReactNode } from 'react';
import { experimentColumnLabels } from '../experiment-columns';
import { useExperimentsList } from './experiments-list-context';
import type { ExperimentsListSelection, ExperimentsSortKey } from './experiments-list-context';
import { DataList } from '@/ds/components/DataList';

function SortableHeaderCell({ sortKey, children }: { sortKey: ExperimentsSortKey; children: ReactNode }) {
  const { sort, onSortChange } = useExperimentsList();
  if (!onSortChange) return <DataList.TopCell>{children}</DataList.TopCell>;
  return (
    <DataList.SortableTopCell
      sortKey={sortKey}
      sort={sort?.key === sortKey ? sort.direction : undefined}
      onSortChange={onSortChange}
    >
      {children}
    </DataList.SortableTopCell>
  );
}

function CenteredHeaderCell({ children }: { children: string }) {
  return <DataList.TopCell className="text-center">{children}</DataList.TopCell>;
}

function HeaderCells() {
  const { showUsage } = useExperimentsList();
  return (
    <>
      <DataList.TopCell>{experimentColumnLabels.experiment}</DataList.TopCell>
      <DataList.TopCell>{experimentColumnLabels.description}</DataList.TopCell>
      <DataList.TopCell>{experimentColumnLabels.dataset}</DataList.TopCell>
      <DataList.TopCell>{experimentColumnLabels.target}</DataList.TopCell>
      <SortableHeaderCell sortKey="status">{experimentColumnLabels.status}</SortableHeaderCell>
      <CenteredHeaderCell>{experimentColumnLabels.items}</CenteredHeaderCell>
      <CenteredHeaderCell>{experimentColumnLabels.succeeded}</CenteredHeaderCell>
      <CenteredHeaderCell>{experimentColumnLabels.failed}</CenteredHeaderCell>
      <CenteredHeaderCell>{experimentColumnLabels.duration}</CenteredHeaderCell>
      {showUsage && (
        <>
          <CenteredHeaderCell>{experimentColumnLabels.avgDuration}</CenteredHeaderCell>
          <CenteredHeaderCell>{experimentColumnLabels.tokens}</CenteredHeaderCell>
          <CenteredHeaderCell>{experimentColumnLabels.cost}</CenteredHeaderCell>
        </>
      )}
      <CenteredHeaderCell>{experimentColumnLabels.review}</CenteredHeaderCell>
      <SortableHeaderCell sortKey="createdAt">{experimentColumnLabels.date}</SortableHeaderCell>
      <DataList.TopCell aria-hidden>{null}</DataList.TopCell>
    </>
  );
}

function selectAllState(listedIds: string[], selectedIds: string[]): boolean | 'indeterminate' {
  if (selectedIds.length === 0 || listedIds.length === 0) return false;
  return listedIds.every(id => selectedIds.includes(id)) ? true : 'indeterminate';
}

function SelectableHeader({ selection }: { selection: ExperimentsListSelection }) {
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
        <HeaderCells />
      </DataList.TopCells>
    </DataList.Top>
  );
}

/** The column headers, with a select-all checkbox when the list is selectable. Status and Date sort the list when the host passes `onSortChange`. */
export function ExperimentsListHeader() {
  const { selection } = useExperimentsList();
  if (selection) return <SelectableHeader selection={selection} />;
  return (
    <DataList.Top>
      <HeaderCells />
    </DataList.Top>
  );
}
