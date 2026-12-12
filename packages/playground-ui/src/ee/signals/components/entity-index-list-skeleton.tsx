import { EntityIndexListFrame } from './entity-index-list-frame';
import { DataList } from '@/ds/components/DataList';

const LOADING_COLUMNS = [{}, { align: 'end' }] as const;

export function EntityIndexListSkeleton() {
  return (
    <EntityIndexListFrame>
      <DataList.LoadingRows label="Loading Trace Intelligence agents" columns={LOADING_COLUMNS} />
    </EntityIndexListFrame>
  );
}
