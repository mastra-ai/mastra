import {
  DatasetItemVersionLoading,
  DatasetItemVersionNotPicked,
  DatasetItemVersionNote,
  DatasetItemVersionSelect,
  DatasetItemVersionSelectSkeleton,
  DatasetItemVersionsDiffToggle,
  DatasetItemVersionsPageLayoutRoot,
  DatasetItemVersionsSide,
} from './dataset-item-versions-page-layout-parts';

export const DatasetItemVersionsPageLayout = Object.assign(DatasetItemVersionsPageLayoutRoot, {
  Side: DatasetItemVersionsSide,
  VersionSelect: DatasetItemVersionSelect,
  VersionSelectSkeleton: DatasetItemVersionSelectSkeleton,
  Loading: DatasetItemVersionLoading,
  Note: DatasetItemVersionNote,
  NotPicked: DatasetItemVersionNotPicked,
  DiffToggle: DatasetItemVersionsDiffToggle,
});

export { itemVersionAsItem } from './item-version-as-item';
export type {
  DatasetItemVersionsPageLayoutProps,
  DatasetItemVersionsSideProps,
  DatasetItemVersionSelectProps,
} from './dataset-item-versions-page-layout-parts';
