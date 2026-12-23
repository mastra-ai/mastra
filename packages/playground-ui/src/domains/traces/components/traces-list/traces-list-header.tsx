import { Fragment } from 'react';
import type { TraceCustomColumn } from '../../trace-list-columns';
import { useTracesListContext } from './traces-list-context';
import { TracesListHeaderContext } from './traces-list-header-context';
import { DEFAULT_SORTABLE_FIELDS } from './traces-list-helpers';
import type { TracesListSort, TracesListSortField } from './traces-list-types';
import { TracesDataList } from '@/ds/components/DataList';

export type TracesListHeaderProps = {
  /** Current order of the list; only the header of `sort.field` shows a direction. */
  sort?: TracesListSort;
  /** Headers that become sortable when `onSortChange` is provided. Defaults to Start only. */
  sortableFields?: readonly TracesListSortField[];
  onSortChange?: (sort: TracesListSort) => void;
  /** When provided, custom column headers offer an `is <value>` filter for every value currently listed. */
  onFilterByField?: (field: TraceCustomColumn, value: string) => void;
};

/** The columns' headers, sortable where the host sorts, with an `is <value>` filter on custom columns. */
export function TracesListHeader({
  sort,
  sortableFields = DEFAULT_SORTABLE_FIELDS,
  onSortChange,
  onFilterByField,
}: TracesListHeaderProps) {
  const { columns } = useTracesListContext();
  return (
    <TracesListHeaderContext.Provider value={{ sort, sortableFields, onSortChange, onFilterByField }}>
      <TracesDataList.Top>
        {columns.map(column => (
          <Fragment key={column.key}>{column.header}</Fragment>
        ))}
      </TracesDataList.Top>
    </TracesListHeaderContext.Provider>
  );
}
