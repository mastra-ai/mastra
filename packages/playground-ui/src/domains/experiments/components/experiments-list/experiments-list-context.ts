import type { DatasetExperiment } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { useDataListKeyboard } from '@/ds/components/DataList';
import type { ListSort } from '@/lib/sort/sort-by';

export type ExperimentsSortKey = 'createdAt' | 'status';

export type ExperimentsListRowProps = ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;

export interface ExperimentsListSelection {
  selectedExperimentIds: string[];
  onToggleSelection: (experimentId: string) => void;
  /** Receives the ids currently listed, in display order. */
  onToggleAll: (listedExperimentIds: string[]) => void;
  /** Only experiments of this dataset can join the selection; the others get a disabled checkbox. */
  comparableDatasetId?: string;
}

export type ExperimentsListContextValue = {
  /** The listed experiments, in display order. */
  experiments: DatasetExperiment[];
  /** Whether the rows show the avg duration, tokens and cost columns. */
  showUsage: boolean;
  sort?: ListSort<ExperimentsSortKey>;
  onSortChange?: (direction: 'asc' | 'desc', key: ExperimentsSortKey) => void;
  selection?: ExperimentsListSelection;
  getRowProps: (index: number) => ExperimentsListRowProps;
};

export const ExperimentsListContext = createContext<ExperimentsListContextValue | undefined>(undefined);

export function useExperimentsList(): ExperimentsListContextValue {
  const context = useContext(ExperimentsListContext);
  if (!context) throw new Error('ExperimentsList parts must be rendered inside <ExperimentsList>.');
  return context;
}
