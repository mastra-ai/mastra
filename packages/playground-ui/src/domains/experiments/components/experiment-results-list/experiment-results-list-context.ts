import { createContext, useContext } from 'react';
import type {
  ExperimentResultsListColumn,
  ExperimentResultsListItem,
  ExperimentResultsListSelection,
} from './experiment-results-list-types';
import type { useDataListKeyboard } from '@/ds/components/DataList';

export type ExperimentResultsListRowProps = ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;

export type ExperimentResultsListContextValue = {
  /** The listed results, in display order. */
  results: ExperimentResultsListItem[];
  columns: ExperimentResultsListColumn[];
  selection?: ExperimentResultsListSelection;
  getRowProps: (index: number) => ExperimentResultsListRowProps;
};

export const ExperimentResultsListContext = createContext<ExperimentResultsListContextValue | undefined>(undefined);

export function useExperimentResultsList(): ExperimentResultsListContextValue {
  const context = useContext(ExperimentResultsListContext);
  if (!context) throw new Error('ExperimentResultsList parts must be rendered inside <ExperimentResultsList>.');
  return context;
}
