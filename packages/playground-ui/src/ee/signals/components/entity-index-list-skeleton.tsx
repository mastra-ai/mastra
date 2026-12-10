import { EntityIndexListFrame } from './entity-index-list-frame';
import { DataList } from '@/ds/components/DataList';

export function EntityIndexListSkeleton() {
  return (
    <EntityIndexListFrame>
      <DataList.LoadingRows label="Loading Trace Intelligence agents" />
    </EntityIndexListFrame>
  );
}
