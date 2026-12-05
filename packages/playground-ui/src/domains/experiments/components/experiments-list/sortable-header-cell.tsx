import type { ReactNode } from 'react';
import type { ExperimentsSortKey } from './experiments-list-context';
import { useExperimentsList } from './experiments-list-context';
import { DataList } from '@/ds/components/DataList';

export function SortableHeaderCell({ sortKey, children }: { sortKey: ExperimentsSortKey; children: ReactNode }) {
  const { sort, onSortChange } = useExperimentsList();
  if (!onSortChange) return <DataList.TopCell>{children}</DataList.TopCell>;
  return (
    <DataList.SortableTopCell
      sortKey={sortKey}
      sort={sort?.key === sortKey ? sort.direction : undefined}
      onSortChange={onSortChange}
    >
      {children}
    </DataList.SortableTopCell>
  );
}
