import type { DatasetExperiment } from '@mastra/client-js';
import type { RenameExperimentPatch } from '../rename-experiment-dialog';
import { ComparisonSideTitle } from './comparison-side-title';
import { columnLabel } from './constants';
import { useExperimentsComparison } from './experiments-comparison-context';
import { comparisonCell, comparisonGridRow } from './experiments-comparison-grid';
import { cn } from '@/utils/cn';

export interface ExperimentsComparisonTitlesProps {
  /** Makes the given contender the baseline. */
  onSetBaseline?: (experimentId: string) => void;
  /** When provided, each column title offers to rename its experiment. */
  onRenameExperiment?: (experiment: DatasetExperiment, patch: RenameExperimentPatch) => Promise<void>;
}

/** The column titles. They stay pinned while scrolling down, so every column still says which experiment it is. */
export function ExperimentsComparisonTitles({ onSetBaseline, onRenameExperiment }: ExperimentsComparisonTitlesProps) {
  const { experimentIds, experimentsById } = useExperimentsComparison();

  return (
    <div role="row" className={cn(comparisonGridRow, 'sticky top-0 z-20 bg-background')}>
      <div role="columnheader" aria-label="Items" className={comparisonCell} />
      {experimentIds.map((experimentId, index) => {
        const experiment = experimentsById[experimentId];
        return (
          <div
            key={experimentId}
            role="columnheader"
            aria-label={columnLabel(index)}
            className={cn(comparisonCell, 'border-b')}
          >
            <ComparisonSideTitle
              role={index === 0 ? 'baseline' : 'contender'}
              label={columnLabel(index)}
              experiment={experiment}
              onSetBaseline={index > 0 && onSetBaseline ? () => onSetBaseline(experimentId) : undefined}
              onRename={experiment && onRenameExperiment ? patch => onRenameExperiment(experiment, patch) : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}
