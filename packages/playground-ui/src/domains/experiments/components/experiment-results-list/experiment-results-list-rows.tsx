import { useExperimentResultsList } from './experiment-results-list-context';
import { ExperimentResultsListRow } from './experiment-results-list-row';
import type { ExperimentResultsListItem } from './experiment-results-list-types';

export interface ExperimentResultsListRowsProps {
  /** Opens (or closes) a result, e.g. in the host's item panel. */
  onResultClick: (result: ExperimentResultsListItem) => void;
  /** Highlights the row of the open result. */
  featuredResultId?: string;
}

/** One row per listed result, each drawing the composed columns. */
export function ExperimentResultsListRows({ onResultClick, featuredResultId }: ExperimentResultsListRowsProps) {
  const { results, getRowProps } = useExperimentResultsList();
  return results.map((result, index) => (
    <ExperimentResultsListRow
      key={result.id}
      result={result}
      rowProps={getRowProps(index)}
      featured={result.id === featuredResultId}
      onClick={() => onResultClick(result)}
    />
  ));
}
