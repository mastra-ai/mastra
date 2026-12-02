import {
  DatasetVersionsHeader,
  DatasetVersionsHeaderSkeleton,
  DatasetVersionsPageLayoutRoot,
  DatasetVersionsPickTwo,
} from './dataset-versions-page-layout-parts';

export const DatasetVersionsPageLayout = Object.assign(DatasetVersionsPageLayoutRoot, {
  Header: DatasetVersionsHeader,
  HeaderSkeleton: DatasetVersionsHeaderSkeleton,
  PickTwo: DatasetVersionsPickTwo,
});
export type { DatasetVersionsPageLayoutProps, DatasetVersionsHeaderProps } from './dataset-versions-page-layout-parts';
