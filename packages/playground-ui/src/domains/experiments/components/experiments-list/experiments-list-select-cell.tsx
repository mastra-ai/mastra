import type { DatasetExperiment } from '@mastra/client-js';
import type { ExperimentsListSelection } from './experiments-list-context';
import { DataList } from '@/ds/components/DataList';

export function ExperimentsListSelectCell({
  experiment,
  selection,
}: {
  experiment: DatasetExperiment;
  selection: ExperimentsListSelection;
}) {
  const isSelected = selection.selectedExperimentIds.includes(experiment.id);
  const isOutsideComparableDataset =
    selection.comparableDatasetId !== undefined && experiment.datasetId !== selection.comparableDatasetId;
  return (
    <DataList.SelectCell
      checked={isSelected}
      disabled={!isSelected && isOutsideComparableDataset}
      onToggle={() => selection.onToggleSelection(experiment.id)}
      aria-label={`Select experiment ${experiment.id}`}
    />
  );
}
