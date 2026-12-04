import { experimentColumnLabels } from '../experiment-columns';
import { CenteredHeaderCell } from './centered-header-cell';
import { useExperimentsList } from './experiments-list-context';
import { SortableHeaderCell } from './sortable-header-cell';
import { DataList } from '@/ds/components/DataList';

export function ExperimentsListHeaderCells() {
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
