import { DatasetVersionsHeader } from './dataset-versions-header';
import { DatasetVersionsHeaderSkeleton } from './dataset-versions-header-skeleton';
import { DatasetVersionsPageLayoutRoot } from './dataset-versions-page-layout-root';
import { DatasetVersionsPickTwo } from './dataset-versions-pick-two';

export const DatasetVersionsPageLayout = Object.assign(DatasetVersionsPageLayoutRoot, {
  Header: DatasetVersionsHeader,
  HeaderSkeleton: DatasetVersionsHeaderSkeleton,
  PickTwo: DatasetVersionsPickTwo,
});
export type { DatasetVersionsPageLayoutProps } from './dataset-versions-page-layout-root';
export type { DatasetVersionsHeaderProps } from './dataset-versions-header';
