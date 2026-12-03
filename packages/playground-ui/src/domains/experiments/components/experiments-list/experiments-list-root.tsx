import type { DatasetExperiment } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { ExperimentsListContext } from './experiments-list-context';
import type { ExperimentsListContextValue } from './experiments-list-context';
import { experimentsListColumns } from './helpers';
import { DataList, DataListSkeleton, useDataListKeyboard } from '@/ds/components/DataList';

export type ExperimentsListProps = Pick<ExperimentsListContextValue, 'sort' | 'onSortChange' | 'selection'> & {
  /**
   * The experiments to list, in order. Narrow them first with `filterExperiments`, and order them with
   * `newestFirst` when the server does not sort them.
   */
  experiments: DatasetExperiment[];
  /** Adds the avg duration, tokens and cost columns; leave it off when the store cannot serve metrics. */
  showUsage?: boolean;
  /** Whether arrow-key roving listens on the document. Defaults to `true`. */
  keyboardGlobal?: boolean;
  /** `ExperimentsList.Header`, `ExperimentsList.Rows`, then the footer the host picks (`NoMatch`, `NextPage`, `LoadingMore`). */
  children: ReactNode;
};

/** The experiments the host loaded, as a sortable, selectable list. It never fetches: every part reads what is given here. */
export function ExperimentsListRoot({
  experiments,
  showUsage = false,
  sort,
  onSortChange,
  selection,
  keyboardGlobal = true,
  children,
}: ExperimentsListProps) {
  const { containerRef, getRowProps } = useDataListKeyboard({ count: experiments.length, global: keyboardGlobal });
  const columns = experimentsListColumns({ showUsage });

  return (
    <ExperimentsListContext.Provider value={{ experiments, showUsage, sort, onSortChange, selection, getRowProps }}>
      <DataList columns={selection ? `auto ${columns}` : columns} scrollRef={containerRef}>
        {children}
      </DataList>
    </ExperimentsListContext.Provider>
  );
}

export interface ExperimentsListSkeletonProps {
  /** Whether the list will show the usage columns, so the skeleton keeps their place. */
  showUsage?: boolean;
}

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export const ExperimentsListSkeleton = ({ showUsage = false }: ExperimentsListSkeletonProps) => (
  <DataListSkeleton label="Loading experiments" columns={experimentsListColumns({ showUsage })} />
);
