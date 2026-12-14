import type { ReactNode } from 'react';
import { useTracesListHeader } from './traces-list-header-context';
import type { TracesListSortField } from './traces-list-types';
import { TracesDataList } from '@/ds/components/DataList';

export type TracesListSortableHeaderCellProps = {
  field: TracesListSortField;
  /** Names the column for screen readers when the visible label is abbreviated. */
  label?: string;
  align?: 'end';
  /** The header when the list can't be sorted by `field` (the header's `sortableFields` lack it). */
  fallback: ReactNode;
  children: ReactNode;
};

/** A header that sorts the list by `field` when the enclosing `TracesList.Header` can; `fallback` otherwise. */
export function TracesListSortableHeaderCell({
  field,
  label,
  align,
  fallback,
  children,
}: TracesListSortableHeaderCellProps) {
  const { sort, sortableFields, onSortChange } = useTracesListHeader();
  if (!onSortChange || !sortableFields.includes(field)) return fallback;
  return (
    <TracesDataList.SortableTopCell
      sortKey={field}
      sort={sort?.field === field ? sort.direction : undefined}
      onSortChange={direction => onSortChange({ field, direction })}
      label={label}
      align={align}
    >
      {children}
    </TracesDataList.SortableTopCell>
  );
}
