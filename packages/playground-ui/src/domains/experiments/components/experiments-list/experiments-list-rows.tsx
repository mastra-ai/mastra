import type { DatasetExperiment } from '@mastra/client-js';
import { useRef, useState } from 'react';
import type { MouseEvent, ReactNode, SyntheticEvent } from 'react';
import { columnLabel, sideVariant } from '../comparison/constants';
import { DeleteExperimentDialog } from '../delete-experiment-dialog';
import { ExperimentRowCells } from '../experiment-row-cells';
import type { ExperimentSelectionRole } from '../experiment-row-cells';
import { ExperimentUsageCells } from '../experiment-usage-cells';
import { useExperimentsList } from './experiments-list-context';
import type { ExperimentsListRowProps, ExperimentsListSelection } from './experiments-list-context';
import { datasetLabel } from './helpers';
import type { TargetRegistries } from '@/domains/experiments/utils/target-name';
import { Button } from '@/ds/components/Button';
import { DataList } from '@/ds/components/DataList';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { useLinkComponent } from '@/lib/framework';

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

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

function selectionRoleOf(index: number): ExperimentSelectionRole | undefined {
  if (index === -1) return undefined;
  return { label: columnLabel(index), variant: index === 0 ? sideVariant.baseline : sideVariant.contender };
}

function SelectCell({ experiment, selection }: { experiment: DatasetExperiment; selection: ExperimentsListSelection }) {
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

function DeleteButton({ experiment, onClick }: { experiment: DatasetExperiment; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Delete experiment"
      aria-label={`Delete experiment ${experiment.name ?? experiment.id}`}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <TrashIcon />
    </Button>
  );
}

/**
 * The wrapper owns focus, roving and activation so the whole row activates; the link or button and the
 * delete button stop propagation to avoid a double activation.
 */
function ExperimentRow({
  experiment,
  rowProps,
  onSelect,
  featured,
  leadingCell,
  actions,
  children,
}: {
  experiment: DatasetExperiment;
  rowProps: ExperimentsListRowProps;
  onSelect?: () => void;
  featured: boolean;
  /** Rendered in the first column (the selection checkbox); shifts the row content one column right. */
  leadingCell?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const colStart = leadingCell ? 2 : undefined;
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);

  return (
    <DataList.RowWrapper {...rowProps} onSelectRow={onSelect ?? (() => linkRef.current?.click())}>
      {leadingCell}
      {onSelect ? (
        <DataList.RowButton
          colStart={colStart}
          colEnd={-2}
          featured={featured}
          tabIndex={-1}
          onClick={(event: MouseEvent) => {
            event.stopPropagation();
            onSelect();
          }}
        >
          {children}
        </DataList.RowButton>
      ) : (
        <DataList.RowLink
          ref={linkRef}
          colStart={colStart}
          colEnd={-2}
          featured={featured}
          to={paths.experimentLink(experiment.id)}
          LinkComponent={Link}
          tabIndex={-1}
          onClick={stopPropagation}
        >
          {children}
        </DataList.RowLink>
      )}
      <DataList.ActionsCell className="pl-2">{actions}</DataList.ActionsCell>
    </DataList.RowWrapper>
  );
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
          <ExperimentRow
            key={experiment.id}
            experiment={experiment}
            rowProps={getRowProps(index)}
            onSelect={onSelectExperiment ? () => onSelectExperiment(experiment) : undefined}
            featured={selectionIndex !== -1 || selectedExperimentId === experiment.id}
            leadingCell={selection && <SelectCell experiment={experiment} selection={selection} />}
            actions={
              onDeleteExperiment && (
                <DeleteButton experiment={experiment} onClick={() => setExperimentToDelete(experiment)} />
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
          </ExperimentRow>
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
