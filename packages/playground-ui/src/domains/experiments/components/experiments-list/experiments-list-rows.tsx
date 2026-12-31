import type { DatasetExperiment } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { columnLabel, sideVariant } from '../comparison/constants';
import { DeleteExperimentDialog } from '../delete-experiment-dialog';
import { ExperimentRowCells } from '../experiment-row-cells';
import type { ExperimentSelectionRole } from '../experiment-row-cells';
import { ExperimentUsageCells } from '../experiment-usage-cells';
import { useExperimentsList } from './experiments-list-context';
import { ExperimentsListDeleteButton } from './experiments-list-delete-button';
import { ExperimentsListRow } from './experiments-list-row';
import { ExperimentsListSelectCell } from './experiments-list-select-cell';
import { datasetLabel } from './helpers';
import type { TargetRegistries } from '@/domains/experiments/utils/target-name';

const NO_DATASET_NAMES: ReadonlyMap<string, string> = new Map();

export interface ExperimentsListRowsProps {
  /** Dataset names by id; an experiment whose dataset is not here shows the dataset's short id. */
  datasetNames?: ReadonlyMap<string, string>;
  /** Agents, workflows, scorers and processors used to name each target; unknown targets show their id. */
  targetRegistries?: TargetRegistries;
  /**
   * The usage cells of a row when the list shows usage: `ExperimentsList.Usage` once the host has the metrics,
   * `ExperimentsList.UsageSkeleton` while it loads them, `ExperimentsList.UsageError` when they failed.
   */
  usage?: (experiment: DatasetExperiment) => ReactNode;
  /**
   * The Review cell of a row: `ExperimentsList.Review` once the host has the review summary,
   * `ExperimentsList.ReviewSkeleton` while it loads it, `ExperimentsList.ReviewError` when it failed.
   */
  review?: (experiment: DatasetExperiment) => ReactNode;
  /** Deletes one experiment after the row's confirmation dialog. Rows get no delete button without it. */
  onDeleteExperiment?: (experimentId: string) => Promise<void>;
  /** Rows call this instead of navigating to the experiment page (e.g. to open a side panel). */
  onSelectExperiment?: (experiment: DatasetExperiment) => void;
  /** Highlights the row of this experiment; only meaningful with `onSelectExperiment`. */
  selectedExperimentId?: string;
}

function selectionRoleOf(index: number): ExperimentSelectionRole | undefined {
  if (index === -1) return undefined;
  return { label: columnLabel(index), variant: index === 0 ? sideVariant.baseline : sideVariant.contender };
}

/** The listed experiments, one row each. */
export function ExperimentsListRows({
  datasetNames = NO_DATASET_NAMES,
  targetRegistries,
  usage,
  review,
  onDeleteExperiment,
  onSelectExperiment,
  selectedExperimentId,
}: ExperimentsListRowsProps) {
  const { experiments, showUsage, selection, getRowProps } = useExperimentsList();
  const [experimentToDelete, setExperimentToDelete] = useState<DatasetExperiment>();
  const usageOf = (experiment: DatasetExperiment) => (usage ? usage(experiment) : <ExperimentUsageCells />);

  return (
    <>
      {experiments.map((experiment, index) => {
        const selectionIndex = selection?.selectedExperimentIds.indexOf(experiment.id) ?? -1;
        return (
          <ExperimentsListRow
            key={experiment.id}
            experiment={experiment}
            rowProps={getRowProps(index)}
            onSelect={onSelectExperiment ? () => onSelectExperiment(experiment) : undefined}
            featured={selectionIndex !== -1 || selectedExperimentId === experiment.id}
            leadingCell={selection && <ExperimentsListSelectCell experiment={experiment} selection={selection} />}
            actions={
              onDeleteExperiment && (
                <ExperimentsListDeleteButton
                  experiment={experiment}
                  onClick={() => setExperimentToDelete(experiment)}
                />
              )
            }
          >
            <ExperimentRowCells
              experiment={experiment}
              datasetName={datasetLabel(experiment, datasetNames)}
              targetRegistries={targetRegistries}
              selectionRole={selectionRoleOf(selectionIndex)}
              usage={showUsage && usageOf(experiment)}
              review={review?.(experiment)}
            />
          </ExperimentsListRow>
        );
      })}

      {experimentToDelete && onDeleteExperiment && (
        <DeleteExperimentDialog
          open
          onOpenChange={open => {
            if (!open) setExperimentToDelete(undefined);
          }}
          experimentId={experimentToDelete.id}
          experimentName={experimentToDelete.name ?? undefined}
          onDelete={() => onDeleteExperiment(experimentToDelete.id)}
        />
      )}
    </>
  );
}
