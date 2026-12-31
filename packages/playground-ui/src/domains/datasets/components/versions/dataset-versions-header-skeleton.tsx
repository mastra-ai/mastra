import type { DatasetVersionsHeaderProps } from './dataset-versions-header';
import { DatasetVersionsHeaderFrame } from './dataset-versions-header-frame';
import { SkeletonText } from '@/ds/components/Skeleton';

/** The header while the host loads the dataset. */
export function DatasetVersionsHeaderSkeleton({ datasetHref }: Pick<DatasetVersionsHeaderProps, 'datasetHref'>) {
  return <DatasetVersionsHeaderFrame datasetHref={datasetHref} description={<SkeletonText className="w-56" />} />;
}
